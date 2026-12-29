import { randomUUID } from "node:crypto";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { normalizeError } from "@trading-model/contracts/errors";
import { isExpectedPublisher } from "@trading-model/contracts/event-routes";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { Message } from "@trading-model/contracts/message-types";
import { withTimeout } from "@trading-model/contracts/retry";
import { computeExponentialBackoffWithJitter } from "@trading-model/primitives/backoff-config";
import type {
	SequenceNumber,
	Topic,
} from "@trading-model/primitives/primitives";
import { DurationMs } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { sleep } from "@trading-model/primitives/sleep";
import { isUnavailableError } from "../shared/errors";
import { runInMessageTraceContext } from "../shared/trace-context";
import {
	ABORT_GRACE_MS,
	DELIVERY_ATTEMPT_TIMEOUT_MS,
	HANDLER_TIMEOUT_MS,
	retryDueMs,
} from "./backoff";
import type { DeadStreams } from "./dead-streams";
import {
	classifyDeliveryError,
	DlqReason,
	MAX_RETRIES,
} from "./delivery-error-classifier";
import type { JournalEntry, JournalGroup } from "./journal.port";
import {
	BUS_DEAD_LETTERS,
	HANDLER_DURATION_SECONDS,
	JOURNAL_OLDEST_PENDING_AGE_SECONDS,
	JOURNAL_PENDING_ENTRIES,
	MESSAGES_DELIVERED_TOTAL,
	MESSAGES_DLQ_TOTAL,
	PUBLISHER_REJECTED_TOTAL,
} from "./metrics";
import type { RedisMessageJournal } from "./redis-journal";

const DEFAULT_CONCURRENCY = 100;
/** A blocking read ends after this long without entry, so the loop sees a stop. */
const BLOCK_MS = 1000;
const CLAIM_EVERY_MS = 2000;
/** Ceiling of the wait between two retries after a failed loop turn (Redis down). */
const ERROR_BACKOFF_MAX_MS = 30_000;
/** A consumer with nothing pending and silent this long is a dead replica: removed from the group. */
const CONSUMER_IDLE_MS = 10 * 60_000;
/** Between two reads of the backlog and prunes of dead consumers: a few Redis calls per topic, never per message. */
const LAG_EVERY_MS = 15_000;

export interface BusConsumerOptions {
	journal: RedisMessageJournal;
	deadStreams: DeadStreams;
	/** Consumer group: the subscriber service, one group per service. */
	service: string;
	/** Handlers running at once per topic (default 100). */
	concurrency?: number;
	/** Throws to retry; `signal` aborts at the handler deadline (stop the work, it is redelivered); a `DeadLetterError` dead-letters at once. */
	handle: (message: Message, signal: AbortSignal) => Promise<void>;
	/** Called once an entry is in the dead stream. */
	onDeadLetter?: (
		group: JournalGroup,
		message: Message,
		reason: string,
		deadId: string
	) => void;
}

/**
 * In-process consumer of the journal (ADR-0073): one loop per topic,
 * `XREADGROUP` for new entries, `XPENDING` + `XCLAIM` for retries that are
 * due (backoff and limits of ADR-0073), `XACK` on success.
 * Replicas of a service share the group: one of them gets each entry.
 */
export class BusConsumer {
	/** Name of this replica in the group. */
	private readonly _consumer: string;
	private readonly _loops: Promise<void>[] = [];
	private _stopped = true;
	/** Aborted by stop(): ends the wait between two retries. */
	private _wake = new AbortController();
	private _lagTimer?: NodeJS.Timeout;

	constructor(private readonly _options: BusConsumerOptions) {
		this._consumer = `${_options.service}-${randomUUID()}`;
	}

	/** Creates the groups (messages wait for a service that is down), then starts one loop per topic. */
	async start(topics: readonly string[]): Promise<void> {
		this._stopped = false;
		this._wake = new AbortController();
		const groups = topics.map((topic) => ({
			topic: topic as Topic,
			service: this._options.service,
		}));
		await Promise.all(
			groups.map((group) => this._options.journal.register(group))
		);
		this._loops.push(...groups.map((group) => this._loop(group)));
		this._lagTimer = setInterval(() => {
			void this._publishLag(topics);
			void this._pruneConsumers(groups);
		}, LAG_EVERY_MS);
		this._lagTimer.unref();
	}

	async stop(): Promise<void> {
		this._stopped = true;
		this._wake.abort();
		clearInterval(this._lagTimer);
		this._options.journal.close();
		await Promise.all(this._loops);
		// A loop between its stop test and a read may have reopened a reader.
		this._options.journal.close();
		this._loops.length = 0;
	}

	/** Sets the backlog and dead-letter gauges of this service's groups; a failed read drops the series (a stale value would fake or hide a backlog). */
	private async _publishLag(topics: readonly string[]): Promise<void> {
		const { journal, deadStreams, service } = this._options;
		// Both reads first, then reset + set in one turn (no await between): a scrape never sees the gauges empty. Each read fails alone.
		const read = async <Result>(what: string, get: () => Promise<Result>) => {
			try {
				return await get();
			} catch (err) {
				getLogger().error(`Bus ${what} not published`, {
					context: { service },
					error: normalizeError(err),
				});
			}
		};
		const [lags, dead] = await Promise.all([
			// Only the consumed topics: a dropped one keeps its group (issue #2479) but may have left the ACL.
			read("lag", () => journal.lag(service, topics)),
			read("dead letters", () =>
				Promise.all(topics.map((topic) => deadStreams.length(topic)))
			),
		]);
		JOURNAL_PENDING_ENTRIES.reset();
		JOURNAL_OLDEST_PENDING_AGE_SECONDS.reset();
		BUS_DEAD_LETTERS.reset();
		for (const lag of lags ?? []) {
			const labels = { topic: lag.topic, service };
			JOURNAL_PENDING_ENTRIES.set(labels, lag.pending);
			JOURNAL_OLDEST_PENDING_AGE_SECONDS.set(
				labels,
				lag.oldestPendingAgeMs / 1000
			);
		}
		for (const [index, topic] of topics.entries()) {
			if (dead) {
				BUS_DEAD_LETTERS.set({ topic }, dead[index] ?? 0);
			}
		}
	}

	/** Housekeeping, apart from the delivery loops: a failure (e.g. NOPERM before the ACL ships) is only logged. */
	private async _pruneConsumers(
		groups: readonly JournalGroup[]
	): Promise<void> {
		for (const group of groups) {
			try {
				await this._options.journal.pruneConsumers(
					group,
					this._consumer,
					CONSUMER_IDLE_MS
				);
			} catch (err) {
				getLogger().warn("Bus consumer prune failed", {
					context: { topic: group.topic, service: group.service },
					error: normalizeError(err),
				});
			}
		}
	}

	private async _loop(group: JournalGroup): Promise<void> {
		const { journal, concurrency = DEFAULT_CONCURRENCY } = this._options;
		const retry = {
			floorMs: DELIVERY_ATTEMPT_TIMEOUT_MS,
			dueAfterMs: retryDueMs,
		};
		let lastClaim = 0;
		// A slow entry holds only its own slot: reads refill the free ones.
		const inFlight = new Set<Promise<void>>();
		// Entries whose handler still runs: a claim must not start them twice.
		const handling = new Set<string>();
		let failures = 0;
		try {
			while (!this._stopped) {
				try {
					if (inFlight.size >= concurrency) {
						await Promise.race(inFlight);
						continue;
					}
					const claim = Date.now() - lastClaim >= CLAIM_EVERY_MS;
					if (claim) {
						lastClaim = Date.now();
					}
					const entries = claim
						? await journal.claimDue(
								group,
								this._consumer,
								retry,
								concurrency - inFlight.size,
								handling
							)
						: [];
					const free = concurrency - inFlight.size - entries.length;
					if (free > 0) {
						entries.push(
							...(await journal.readNew(group, this._consumer, free, BLOCK_MS))
						);
					}
					for (const entry of entries) {
						handling.add(entry.id);
						const task = this._process(group, entry).finally(() => {
							inFlight.delete(task);
							handling.delete(entry.id);
						});
						inFlight.add(task);
					}
					if (failures > 0) {
						getLogger().info("Bus consumer loop recovered", {
							context: { topic: group.topic, service: group.service },
						});
						failures = 0;
					}
				} catch (err) {
					if (this._stopped) {
						return;
					}
					// One error line per outage: the retries stay silent until a read succeeds.
					if (failures === 0) {
						getLogger().error("Bus consumer loop failed", {
							context: { topic: group.topic, service: group.service },
							error: normalizeError(err),
						});
					}
					await sleep(
						computeExponentialBackoffWithJitter(failures++, {
							baseDelayMs: DurationMs.of(BLOCK_MS),
							maxDelayMs: DurationMs.of(ERROR_BACKOFF_MAX_MS),
						}),
						this._wake.signal
					);
				}
			}
		} finally {
			await Promise.all(inFlight);
		}
	}

	private async _process(
		group: JournalGroup,
		entry: JournalEntry
	): Promise<void> {
		const { journal, deadStreams, onDeadLetter } = this._options;
		const context = {
			topic: group.topic,
			service: group.service,
			entryId: entry.id,
		};
		const deadLetter = async (reason: string): Promise<void> => {
			const id = await deadStreams.deadLetter(
				group,
				entry.id,
				entry.message,
				reason,
				entry.deliveries
			);
			MESSAGES_DLQ_TOTAL.inc({ topic: group.topic, reason });
			onDeadLetter?.(group, entry.message, reason, id);
		};
		try {
			const publisher = entry.message?.metadata?.publisher?.serviceName;
			if (typeof publisher !== "string") {
				await deadLetter(
					"invalid envelope: metadata.publisher.serviceName missing"
				);
				return;
			}
			// Only a crash gets here past the limit: the classifier below never saw those deliveries.
			if (entry.deliveries > MAX_RETRIES) {
				await deadLetter(DlqReason.MaxRetriesExceeded);
				return;
			}
			if (!isExpectedPublisher(group.topic, publisher)) {
				// A sender-supplied name would make the label unbounded.
				PUBLISHER_REJECTED_TOTAL.inc({
					topic: group.topic,
					publisher: Object.values<string>(ServiceInstanceName).includes(
						publisher
					)
						? publisher
						: "unknown",
				});
				getLogger().error(
					"Bus entry rejected: publisher not allowed on topic",
					{
						context: { ...context, publisher },
					}
				);
				await journal.ack(group, entry.id);
				return;
			}
			// The payload schema and the audit trail follow metadata.topic: it must be the stream's.
			if (entry.message.metadata.topic !== group.topic) {
				await deadLetter(
					"invalid envelope: metadata.topic differs from the stream"
				);
				return;
			}
			try {
				await runInMessageTraceContext(entry.message.metadata, () =>
					this._handle(group.topic, entry.message)
				);
				MESSAGES_DELIVERED_TOTAL.inc({ topic: group.topic, status: "success" });
			} catch (err) {
				MESSAGES_DELIVERED_TOTAL.inc({ topic: group.topic, status: "failed" });
				const reason = classifyDeliveryError(
					err,
					entry.deliveries as SequenceNumber
				);
				getLogger().warn("Bus handler failed", {
					context: { ...context, deliveries: entry.deliveries, reason },
					error: normalizeError(err),
				});
				// No reason: left pending, due again after the backoff.
				if (reason) {
					await deadLetter(reason);
				} else if (isUnavailableError(err)) {
					await journal.refundDelivery(
						group,
						this._consumer,
						entry.id,
						entry.deliveries
					);
				}
				return;
			}
			await journal.ack(group, entry.id);
		} catch (err) {
			// Left pending: the next claim settles it again.
			getLogger().error("Bus entry not settled", {
				context,
				error: normalizeError(err),
			});
		}
	}

	/** Runs the handler under its deadline, in one `process <topic>` span, and times it. */
	private _handle(topic: Topic, message: Message): Promise<void> {
		const { handle, service } = this._options;
		return trace
			.getTracer("messaging-client")
			.startActiveSpan(`process ${topic}`, async (span) => {
				const stopTimer = HANDLER_DURATION_SECONDS.startTimer({
					topic,
					service,
				});
				const abort = new AbortController();
				let running: Promise<void> | undefined;
				try {
					running = handle(message, abort.signal);
					await withTimeout(
						running,
						HANDLER_TIMEOUT_MS,
						"Bus handler timed out"
					);
				} catch (err) {
					const error = normalizeError(err);
					span.recordException(error);
					span.setStatus({
						code: SpanStatusCode.ERROR,
						message: error.message,
					});
					abort.abort(err);
					// The slot stays taken until the handler returns (or the grace ends): concurrency stays bounded.
					await Promise.race([
						// biome-ignore lint/plugin: the late error of the abandoned handler is not the failure reported (the timeout is); the grace only waits for its return
						running?.catch(() => undefined),
						sleep(ABORT_GRACE_MS),
					]);
					throw err;
				} finally {
					stopTimer();
					span.end();
				}
			});
	}
}
