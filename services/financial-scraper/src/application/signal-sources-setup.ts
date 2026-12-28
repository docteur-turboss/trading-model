import { getLogger } from "@trading-model/contracts/logger-registry";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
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
import { sourceMaxAgeSeconds } from "../domain/cron-period";
import type { QuarantineStore } from "../domain/ports/quarantine-store.port";
import type { SignalStorePort } from "../domain/ports/signal-store.port";
import { dailyRequests, type Source } from "../domain/signals";
import { FAILURES } from "./signal-collector";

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
