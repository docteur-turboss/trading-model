import { createHash } from "node:crypto";
import {
	type Asset,
	SIGNAL_SCHEMA_VERSION,
	Signal,
} from "@trading-model/contracts/wire/signals";
import { ENRICHER } from "./enrichment";

const DUPLICATE_WINDOW_MS = 48 * 3_600_000;

export interface CountedDocument {
	id: string;
	firstSeenAt: number;
	assetIds: readonly string[];
	eventTypes: readonly string[];
	/** Absent on documents stored before the deduplication. */
	titleHash?: string | null;
	reliability?: number;
}

/** Undefined for an empty title: it says nothing about the event. */
export function titleHash(title: string): string | undefined {
	const normalized = title
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
	return normalized
		? createHash("sha256").update(normalized).digest("hex")
		: undefined;
}

/**
 * `news_count` and `legal_event_count:litigation` per asset for the UTC day of
 * `now` (ADR-0084): a title seen again within 48 h counts once. Each change is
 * a new signal, dated at the newest document counted (point in time).
 * `documents`: oldest first, from 48 h before the day.
 */
export function dailyAggregates(
	documents: readonly CountedDocument[],
	assets: ReadonlyMap<string, Asset>,
	now: number
): Signal[] {
	const day = new Date(now).toISOString().slice(0, 10);
	const dayStart = Date.parse(day);
	const lastCounted = new Map<string, number>();
	const totals = new Map<
		string,
		{
			asset: Asset;
			metric: string;
			count: number;
			newest: number;
			confidence: number;
		}
	>();
	for (const doc of documents) {
		const metrics = [
			"news_count",
			...doc.eventTypes.map((type) => `legal_event_count:${type}`),
		];
		for (const assetId of doc.assetIds) {
			const asset = assets.get(assetId);
			if (!asset) {
				continue;
			}
			for (const metric of metrics) {
				const key = `${assetId}|${metric}`;
				const seen = `${key}|${doc.titleHash ?? doc.id}`;
				const previous = lastCounted.get(seen);
				if (
					previous !== undefined &&
					doc.firstSeenAt - previous < DUPLICATE_WINDOW_MS
				) {
					continue;
				}
				lastCounted.set(seen, doc.firstSeenAt);
				if (doc.firstSeenAt < dayStart) {
					continue;
				}
				const total = totals.get(key);
				totals.set(key, {
					asset,
					metric,
					count: (total?.count ?? 0) + 1,
					newest: doc.firstSeenAt,
					confidence: Math.min(total?.confidence ?? 1, doc.reliability ?? 1),
				});
			}
		}
	}
	return [...totals.values()].flatMap(
		({ asset, metric, count, newest, confidence }) => {
			const legal = metric !== "news_count";
			const dimension = legal ? "legal" : "social";
			if (!asset.applicableDimensions.includes(dimension)) {
				return [];
			}
			const measure = {
				metric,
				value: count,
				unit: "documents",
				details: {
					enricher: `${ENRICHER.tool}@${ENRICHER.version}`,
					documents: count,
				},
			};
			return Signal.parse({
				id: createHash("sha256")
					.update(JSON.stringify([asset.id, metric, day, newest, count]))
					.digest("hex"),
				schemaVersion: SIGNAL_SCHEMA_VERSION,
				sourceId: "document-aggregates",
				dimension,
				assetId: asset.id,
				sector: null,
				area: null,
				observedAt: new Date(newest).toISOString(),
				ingestedAt: new Date(now).toISOString(),
				confidenceScore: confidence,
				payload: legal
					? { ...measure, jurisdiction: "all" }
					: {
							...measure,
							platform: "news_feeds",
							topic: asset.id,
							period: { start: day, end: day },
						},
			});
		}
	);
}
