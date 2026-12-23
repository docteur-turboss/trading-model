import { createHash } from "node:crypto";
import { getLogger } from "@trading-model/contracts/logger-registry";
import {
	SIGNAL_SCHEMA_VERSION,
	Signal,
} from "@trading-model/contracts/wire/signals";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@trading-model/primitives/time";
import { z } from "zod";
import {
	SIGNAL_COLLECTIONS_TOTAL,
	SIGNAL_LAST_SUCCESS,
	SIGNAL_NEWEST_OBSERVED,
	SIGNAL_SOURCE_DAILY_REQUESTS,
	SIGNAL_SOURCE_DISABLED,
	SIGNAL_SOURCE_MAX_AGE,
	SIGNAL_SOURCE_QUARANTINED,
	SIGNAL_SOURCES,
} from "../config/metrics";
import { fillAssetHoles } from "../config/signal-registry";
import { dailyAggregates, titleHash } from "../domain/aggregates";
import { sourceMaxAgeSeconds } from "../domain/cron-period";
import { enrich } from "../domain/enrichment";
import type { QuarantineStore } from "../domain/ports/quarantine-store.port";
import type { SignalDocumentStorePort } from "../domain/ports/signal-document-store.port";
import {
	type DocumentAdapter,
	HttpStatusError,
	InvalidPayloadError,
	NOT_MODIFIED,
	type SourceAdapter,
	type SourceWorker,
} from "../domain/ports/signal-source.port";
import type { SignalStorePort } from "../domain/ports/signal-store.port";
import { retryAfterMs } from "../domain/retry-after";
import {
	DATE_PLACEHOLDER,
	dailyRequests,
	type SignalRegistry,
	type Source,
	type SourceRequest,
	type Subject,
} from "../domain/signals";
import { SourceQuarantine } from "./source-quarantine";

const FAILURES = [
	"fetch_error",
	"invalid_payload",
	"restatement_gap",
	"store_error",
	"skipped_quarantine",
] as const;
type CollectionResult =
	| "success"
	| "not_modified"
	| "not_found"
	| "rate_limited"
	| (typeof FAILURES)[number];

class StageError extends Error {
	constructor(
		readonly result: CollectionResult,
		readonly error: unknown
	) {
		super(String(error));
	}
}
const stage = <Out>(result: CollectionResult, run: () => Out | Promise<Out>) =>
	Promise.resolve()
		.then(run)
		.catch((error: unknown) => {
			throw new StageError(result, error);
		});
/** An HTTP failure an adapter finds in a 200 body is still a fetch failure: it quarantines. */
function classify(err: unknown): CollectionResult {
	const error = err instanceof StageError ? err.error : err;
	if (error instanceof HttpStatusError) {
		return "fetch_error";
	}
	if (error instanceof InvalidPayloadError) {
		return "invalid_payload";
	}
	return err instanceof StageError ? err.result : "fetch_error";
}

/** A 429 is a deferral (quarantine until Retry-After), not an outage: SignalSourceStale catches a long one. */
const IsRateLimit = (failure?: Error) =>
	failure instanceof HttpStatusError && failure.status === 429;

/**
 * Sets the failure counters of every source to 0: a series born at its first
 * failure has no earlier sample, so `increase()` and SignalCollectionFailing
 * would miss that failure.
 */
export function zeroCollectionFailures(sources: readonly Source[]): void {
	for (const source of sources) {
		for (const result of FAILURES) {
			SIGNAL_COLLECTIONS_TOTAL.inc({ source: source.id, result }, 0);
		}
		SIGNAL_SOURCE_QUARANTINED.set({ source: source.id }, 0);
		SIGNAL_SOURCE_DAILY_REQUESTS.set(
			{ source: source.id },
			dailyRequests(source)
		);
	}
}

/**
 * Sets the freshness gauges of the sources this pod collects: timestamps read
 * back from MySQL (a restart keeps a stale source stale; a source with no
 * signal yet counts from `now`) and the stale threshold.
 */
export async function restoreFreshness(
	sources: readonly Source[],
	store: SignalStorePort,
	now: number,
	successes?: QuarantineStore
): Promise<void> {
	const newest = await store.newestBySource();
	// A series with no new value writes no row: the stored ingestedAt lags the last success.
	const lastSuccess = (await successes?.load()) ?? {};
	for (const source of sources) {
		const stored = newest.get(source.id);
		SIGNAL_LAST_SUCCESS.set(
			{ source: source.id },
			Math.max(stored?.ingestedAt ?? now, lastSuccess[source.id] ?? 0) / 1000
		);
		if (stored && stored.observedAt !== null) {
			SIGNAL_NEWEST_OBSERVED.set(
				{ source: source.id },
				stored.observedAt / 1000
			);
		}
		SIGNAL_SOURCE_MAX_AGE.set(
			{ source: source.id },
			sourceMaxAgeSeconds(source)
		);
	}
}

/**
 * Sets `fs_signal_sources` and names the non-commercial sources (ADR-0075).
 * In production an active non-commercial source missing from `accepted`
 * (`SIGNAL_NON_COMMERCIAL_ACCEPTED`) stops the start.
 */
export function recordSourceTerms(
	sources: readonly Source[],
	guard: {
		active: readonly Source[];
		accepted: string;
		production: boolean;
	}
): void {
	SIGNAL_SOURCES.reset();
	for (const { accessPolicy } of sources) {
		SIGNAL_SOURCES.inc({
			terms: accessPolicy.terms,
			commercial_licence: accessPolicy.commercialLicence ?? "n/a",
		});
	}
	const restricted = sources.filter(
		(source) => source.accessPolicy.terms === "non-commercial"
	);
	if (restricted.length > 0) {
		getLogger().warn("Non-commercial signal sources: no commercial use", {
			sources: restricted.map(
				(source) =>
					`${source.id} (licence ${source.accessPolicy.commercialLicence})`
			),
		});
	}
	const accepted = parseCommaSeparated(guard.accepted);
	const refused = guard.active.filter(
		(source) =>
			source.accessPolicy.terms === "non-commercial" &&
			!accepted.includes(source.id)
	);
	if (guard.production && refused.length > 0) {
		throw new Error(
			`Non-commercial signal source(s) ${refused.map((source) => source.id).join(", ")} active in production: add the id to SIGNAL_NON_COMMERCIAL_ACCEPTED once its terms fit your use, or unset its SIGNAL_KEY_* variable`
		);
	}
}

export interface SignalCollectorDeps {
	worker: SourceWorker;
	adapters: ReadonlyMap<string, SourceAdapter | DocumentAdapter>;
	/** Fills the asset holes of the `history` URL of a restated source. */
	assets: SignalRegistry["assets"];
	store: SignalStorePort;
	/** Written by document adapters (`rss`, ADR-0084). */
	documents: SignalDocumentStorePort;
	now(): number;
	sleep(ms: number): Promise<void>;
	/** Keeps the quarantines across restarts. */
	quarantineStore?: QuarantineStore;
	/** Keeps the last success of each source (epoch ms) across restarts. */
	successStore?: QuarantineStore;
}

const QUARANTINE_AFTER = 3;
/** A received close this far from the stored one of the same session is a split (ADR-0093). */
const RESTATEMENT_TOLERANCE = 0.05;

function _expandUrl(url: string, ingestedAt: number): string {
	return url.replace(DATE_PLACEHOLDER, (_placeholder, days?: string) => {
		const date = new Date(
			ingestedAt - Number(days ?? 0) * DAY_MS
		).toISOString();
		return days === undefined
			? date.slice(0, 4)
			: date.slice(0, 10).replace(/-/g, "");
	});
}

function _assertCovered(
	stored: readonly Signal[],
	signals: readonly Signal[]
): void {
	const reread = new Set(signals.map(({ id }) => id));
	const lost = stored.filter(({ id }) => !reread.has(id));
	if (lost.length > 0) {
		// A partial rewrite would mix scales, and the new window would hide the split for good.
		throw new Error(
			`Reread lacks stored session(s): ${lost.map(({ observedAt }) => observedAt.slice(0, 10)).join(", ")}`
		);
	}
}

/** Same source, subject, metric and key give the same id: a replay stores nothing twice. */
export function signalId(
	sourceId: string,
	subject: Subject,
	metric: string,
	key: string
): string {
	return createHash("sha256")
		.update(JSON.stringify([sourceId, subject, metric, key]))
		.digest("hex");
}

/** 3: refused (401/403), 2: rate limited (429), 1: any other failure, 0: none. */
function gravity(failure: Error | undefined): number {
	const status = failure instanceof HttpStatusError ? failure.status : 0;
	if (status === 401 || status === 403) {
		return 3;
	}
	return status === 429 ? 2 : failure ? 1 : 0;
}

/**
 * Collects the requests of a source: fetch with the worker,
 * normalize with its adapter, check each payload against the canonical
 * schema of the request's dimension, store (a document adapter's records go to
 * the document store instead). A failed request is logged and
 * counted (`fs_signal_collections_total`), the next ones go on: `collect`
 * never rejects.
 *
 * A source whose fetches keep failing is quarantined (`SourceQuarantine`):
 * after `QUARANTINE_AFTER` failed ticks, at once on 401/403 (24 h) or on a
 * `Retry-After`. `invalid_payload` and `store_error` do not count: the source
 * answers.
 */
export class SignalCollector {
	constructor(private readonly _deps: SignalCollectorDeps) {}

	private readonly _quarantine = new SourceQuarantine(
		HOUR_MS,
		QUARANTINE_AFTER,
		() => this._deps.now(),
		this._deps.quarantineStore
	);

	private _successes: Record<string, number> = {};
	private _successSaved: Promise<void> = Promise.resolve();

	/** Reads the stored quarantines back; call before the first `collect`. */
	async restore(): Promise<void> {
		await this._quarantine.restore();
		this._successes = {
			...(await this._deps.successStore?.load()),
			...this._successes,
		};
	}

	private _markSuccess(sourceId: string, at: number): void {
		SIGNAL_LAST_SUCCESS.set({ source: sourceId }, at / 1000);
		const { successStore } = this._deps;
		if (!successStore) {
			return;
		}
		this._successes[sourceId] = at;
		const snapshot = { ...this._successes };
		// One at a time: a retried older write must not replace a newer table.
		this._successSaved = this._successSaved
			.then(() => successStore.save(snapshot))
			.catch((error: unknown) => {
				getLogger().error("Signal last success not saved", { error });
			});
	}

	async collect(source: Source, signal?: AbortSignal): Promise<void> {
		if (this._quarantine.isOpen(source.id)) {
			SIGNAL_COLLECTIONS_TOTAL.inc({
				source: source.id,
				result: "skipped_quarantine",
			});
			return;
		}
		const spacingMs = MINUTE_MS / source.accessPolicy.maxRequestsPerMinute;
		let fetchFailure: Error | undefined;
		for (const [index, request] of source.requests.entries()) {
			// One after the other, at most maxRequestsPerMinute: free sources are not to be burst.
			if (signal?.aborted) {
				break;
			}
			if (index > 0) {
				await this._deps.sleep(spacingMs);
			}
			const failure = await this._collectRequest(source, request, signal);
			if (failure && gravity(failure) > gravity(fetchFailure)) {
				fetchFailure = failure;
			}
			// A refusal or a limit: more requests only prolong the ban of a free source.
			if (gravity(failure) > 1) {
				break;
			}
		}
		const adapter = this._deps.adapters.get(source.adapter);
		if (adapter && "normalizeDocuments" in adapter) {
			// One recount per collection, after every feed's documents are stored: same final aggregates.
			await this._saveAggregates(source);
		}
		// A cut cycle says nothing about the source: no quarantine step.
		if (signal?.aborted) {
			return;
		}
		if (!fetchFailure) {
			this._quarantine.clear(source.id);
			return;
		}
		const http = fetchFailure instanceof HttpStatusError ? fetchFailure : null;
		const refused = http?.status === 401 || http?.status === 403;
		this._quarantine.fail(
			source.id,
			refused ? 24 * HOUR_MS : retryAfterMs(http?.retryAfter, this._deps.now())
		);
	}

	/**
	 * Fetches and stores one history page (`signal-backfill`). Throws on any
	 * failure, and on an observation the adapter leaves undated: dated at the
	 * first collection, a backfilled value would claim today (ADR-0030).
	 */
	async backfillPage(source: Source, request: SourceRequest): Promise<void> {
		const payload = await this._deps.worker(
			request,
			source.accessPolicy.auth,
			source
		);
		if (payload === NOT_MODIFIED) {
			return;
		}
		await this._deps.store.save(
			this._toSignals(source, request, payload, this._deps.now(), true),
			source.restated
		);
	}

	private async _collectRequest(
		source: Source,
		request: SourceRequest,
		signal?: AbortSignal
	): Promise<Error | undefined> {
		let result: CollectionResult = "success";
		let fetchFailure: Error | undefined;
		let cut = false;
		const ingestedAt = this._deps.now();
		try {
			const { worker } = this._deps;
			const url = _expandUrl(request.url, ingestedAt);
			const payload = await worker(
				{ ...request, url },
				source.accessPolicy.auth,
				source,
				signal
			);
			signal?.throwIfAborted();
			if (payload === NOT_MODIFIED) {
				result = "not_modified";
				this._markSuccess(source.id, ingestedAt);
				return undefined;
			}
			let signals: Signal[] = [];
			let count: number;
			const adapter = this._deps.adapters.get(source.adapter);
			if (adapter && "normalizeDocuments" in adapter) {
				// Document ids hash the source and the item key: a replay stores nothing twice.
				const documents = await stage("invalid_payload", () =>
					adapter
						.normalizeDocuments(payload)
						.map(({ key, text, ...record }) => ({
							...record,
							...(source.namesPersons && {
								title: "",
								url: new URL(record.url).origin,
							}),
							id: createHash("sha256")
								.update(JSON.stringify([source.id, key]))
								.digest("hex"),
							sourceId: source.id,
							enrichment: {
								...enrich(
									source.allLitigation ? `${text}\nlitigation` : text,
									this._deps.assets.values()
								),
								titleHash: titleHash(record.title),
								reliability: source.reliabilityScore,
							},
						}))
				);
				await stage("store_error", () => this._deps.documents.save(documents));
				count = documents.length;
			} else {
				signals = await stage("invalid_payload", () =>
					this._toSignals(source, request, payload, ingestedAt)
				);
				const stale = await stage("store_error", () =>
					this._staleHistory(source, request, signals)
				);
				if (stale) {
					const pages = await this._fetchHistory(
						source,
						stale.requests,
						signal
					);
					// One save with the received window: the series changes scale at once or not at all.
					signals = await stage("invalid_payload", () => [
						...pages.flatMap((page) =>
							this._toSignals(source, request, page, ingestedAt, true)
						),
						...signals,
					]);
					await stage("restatement_gap", () =>
						_assertCovered(stale.stored, signals)
					);
				}
				await stage("store_error", () =>
					this._deps.store.save(signals, source.restated)
				);
				count = signals.length;
			}
			// A {date-N} URL changes every day: its validators would only push the others out.
			if (!request.url.includes("{date-")) {
				await stage("store_error", () => worker.confirm?.(url));
			}
			this._markSuccess(source.id, ingestedAt);
			// observedAt === ingestedAt: the source gave no date, the gauge would follow the clock.
			const dated = signals.filter((sig) => sig.observedAt !== sig.ingestedAt);
			if (dated.length > 0) {
				SIGNAL_NEWEST_OBSERVED.set(
					{ source: source.id },
					dated.reduce(
						(max, sig) => Math.max(max, Date.parse(sig.observedAt)),
						0
					) / 1000
				);
			}
			getLogger().debug("Signals collected", {
				context: { source: source.id, count },
			});
		} catch (err) {
			if (signal?.aborted) {
				// Stopping: not a source failure, no log, no metric.
				cut = true;
				return undefined;
			}
			const error = err instanceof StageError ? err.error : err;
			result = classify(err);
			if (
				error instanceof HttpStatusError &&
				source.accessPolicy.notFoundIsEmpty &&
				error.status === 404
			) {
				result = "not_found";
				this._markSuccess(source.id, ingestedAt);
				getLogger().debug("Signal source has no fact", {
					context: { source: source.id, subject: request.subject },
				});
				return undefined;
			}
			if (result === "fetch_error") {
				fetchFailure =
					error instanceof Error ? error : new Error(String(error));
			}
			getLogger().error("Signal collection failed", {
				context: { source: source.id, subject: request.subject, result },
				error,
			});
		} finally {
			if (!cut) {
				SIGNAL_COLLECTIONS_TOTAL.inc({
					source: source.id,
					result: IsRateLimit(fetchFailure) ? "rate_limited" : result,
				});
			}
		}
		return fetchFailure;
	}

	/** Recounts the current day: after a failure, the next feed of the same day repairs it. */
	private async _saveAggregates(source: Source): Promise<void> {
		const now = this._deps.now();
		// The day before yesterday: 48 h before any document of today.
		const since = now - (now % DAY_MS) - 2 * DAY_MS;
		try {
			await this._deps.store.save(
				dailyAggregates(
					await this._deps.documents.findSince(since),
					this._deps.assets,
					now
				)
			);
		} catch (err) {
			SIGNAL_COLLECTIONS_TOTAL.inc({
				source: source.id,
				result: "store_error",
			});
			getLogger().error("Signal aggregates failed", {
				context: { source: source.id },
				error: err,
			});
		}
	}

	/**
	 * When a received close of a restated source no longer matches the stored
	 * one, or no received session is stored (a split could not be seen): the
	 * stored closes the rewrite must cover, and the history requests,
	 * from the oldest stored session to the first received one. Pages share
	 * their bounds, so the exclusive `end_date` (checked 2026-12-20, #4652) loses
	 * no session. Undefined:
	 * nothing to rewrite.
	 */
	private async _staleHistory(
		source: Source,
		request: SourceRequest,
		signals: readonly Signal[]
	): Promise<
		{ requests: SourceRequest[]; stored: readonly Signal[] } | undefined
	> {
		const { subject, dimension } = request;
		if (!(source.restated && source.history && "assetId" in subject)) {
			return;
		}
		const closes = new Map<string, number>();
		for (const { id, payload } of signals) {
			if ("metric" in payload && payload.metric === "close") {
				closes.set(id, Number(payload.value));
			}
		}
		if (closes.size === 0) {
			return;
		}
		const times = signals.map(({ observedAt }) => Date.parse(observedAt));
		const readFrom = (from: number) =>
			this._deps.store.findForAsset({
				assetId: subject.assetId,
				sector: "",
				areas: [],
				dimensions: [dimension],
				sourceId: source.id,
				metric: "close",
				from,
				to: Math.max(...times) + 1,
				limit: 100_000,
			});
		const received = await readFrom(Math.min(...times));
		const restated = received.some(({ id, payload }) => {
			const close = closes.get(id);
			return (
				close !== undefined &&
				"value" in payload &&
				Math.abs(close / Number(payload.value) - 1) > RESTATEMENT_TOLERANCE
			);
		});
		// No common session: the window has slid past the stored ones, never write it alone.
		const overlaps = received.some(({ id }) => closes.has(id));
		if (overlaps && !restated) {
			return;
		}
		// The rewrite starts at the oldest stored session: only now read it all.
		const stored = await readFrom(0);
		const [oldest] = stored;
		if (!oldest) {
			return;
		}
		const asset = this._deps.assets.get(subject.assetId);
		const url = asset && fillAssetHoles(source.history.url, asset);
		if (!url) {
			throw new Error(`Asset ${subject.assetId} fits no history url`);
		}
		getLogger().warn(
			"Restated close or no common session: rewriting the stored history",
			{
				context: {
					source: source.id,
					assetId: subject.assetId,
					since: oldest.observedAt,
				},
			}
		);
		const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
		const span = source.history.pageDays * DAY_MS;
		const end = Date.parse(day(Math.min(...times)));
		const requests: SourceRequest[] = [];
		for (
			let start = Date.parse(day(Date.parse(oldest.observedAt)));
			start < end;
			start += span
		) {
			requests.push({
				...request,
				url: url
					.replace("{from}", day(start))
					.replace("{to}", day(Math.min(start + span, end))),
			});
		}
		return { requests, stored };
	}

	/** Payloads of the history requests, spaced like any request of the source. */
	private async _fetchHistory(
		source: Source,
		requests: readonly SourceRequest[],
		signal?: AbortSignal
	): Promise<unknown[]> {
		const { worker } = this._deps;
		const payloads: unknown[] = [];
		for (const request of requests) {
			await this._deps.sleep(
				MINUTE_MS / source.accessPolicy.maxRequestsPerMinute
			);
			signal?.throwIfAborted();
			payloads.push(
				await worker(request, source.accessPolicy.auth, source, signal)
			);
			signal?.throwIfAborted();
		}
		return payloads;
	}

	private _toSignals(
		source: Source,
		request: SourceRequest,
		payload: unknown,
		ingestedAt: number,
		requireObservedAt = false
	): Signal[] {
		const adapter = this._deps.adapters.get(source.adapter);
		if (!adapter) {
			throw new Error(`No source adapter named ${source.adapter}`);
		}
		// Only a backfill gets here with one: old documents are refused (ADR-0084 decision 4).
		if ("normalizeDocuments" in adapter) {
			throw new InvalidPayloadError(
				`Adapter ${source.adapter} writes documents: no backfill`
			);
		}
		const { subject, dimension } = request;
		const observations = adapter.normalize(payload, {
			params: request.params,
			ingestedAt: requireObservedAt ? undefined : ingestedAt,
		});
		const ingestedIso = new Date(ingestedAt).toISOString();
		// One parse: Signal checks the payload against its dimension, and metric has no transform.
		return observations.map((observation) => {
			if (requireObservedAt && observation.observedAt === undefined) {
				throw new InvalidPayloadError(
					`Adapter ${source.adapter} leaves observedAt to the collection time: no point-in-time history`
				);
			}
			return Signal.parse({
				id: signalId(
					source.id,
					subject,
					String(observation.payload.metric),
					observation.key
				),
				schemaVersion: SIGNAL_SCHEMA_VERSION,
				sourceId: source.id,
				dimension,
				assetId: "assetId" in subject ? subject.assetId : null,
				sector: "sector" in subject ? subject.sector : null,
				area: "area" in subject ? subject.area : null,
				// Throws on an invalid date: the payload is then invalid.
				observedAt: new Date(
					observation.observedAt ?? ingestedAt
				).toISOString(),
				ingestedAt: ingestedIso,
				confidenceScore: source.reliabilityScore,
				payload: observation.payload,
			});
		});
	}
}

/**
 * User-Agent of every signal request: "<client> <contact e-mail>", the form
 * SEC EDGAR's fair access policy asks for; without e-mail, the repository URL
 * is the contact NWS and Wikimedia accept.
 */
export function signalUserAgent(contactEmail: string): string {
	return `automated news analysis ${contactEmail || "(+https://github.com/docteur-turboss/trading-model)"}`;
}

/**
 * The sources whose key is set. One without its key is skipped with a warning
 * and `fs_signal_source_disabled{reason="missing_key"}` at 1; the others run
 * (CI and dev machines hold no key).
 */
export function scheduledSources(
	sources: readonly Source[],
	env: NodeJS.ProcessEnv
): Source[] {
	return sources.filter(({ id, accessPolicy: { auth } }) => {
		const missing = auth !== "none" && !env[auth.env];
		SIGNAL_SOURCE_DISABLED.set(
			{ source: id, reason: "missing_key" },
			Number(missing)
		);
		if (missing) {
			getLogger().warn("Signal source not scheduled: its API key is unset", {
				source: id,
				env: auth.env,
			});
		}
		return !missing;
	});
}

/** False (logged) for a contact that is no e-mail address; none is allowed. */
export function isUsableContact(contactEmail: string): boolean {
	const usable = !contactEmail || z.email().safeParse(contactEmail).success;
	if (!usable) {
		getLogger().error(
			"Signal collection disabled: SIGNAL_CONTACT_EMAIL is no e-mail address"
		);
	}
	return usable;
}
