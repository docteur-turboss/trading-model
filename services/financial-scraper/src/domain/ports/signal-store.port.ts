import type { Dimension, Signal } from "@trading-model/contracts/wire/signals";

interface AssetSignalsQuery {
	assetId: string;
	/** Sector of the asset: its sector signals are part of the answer. */
	sector: string;
	/** Economic areas of the asset: their signals are part of the answer. */
	areas: readonly string[];
	/** The asset's applicable dimensions: signals of the others are left out. */
	dimensions: readonly Dimension[];
	sourceId?: string;
	/** Only the signals of this metric (`payload.metric`). */
	metric?: string;
	/** Epoch milliseconds, inclusive. */
	from: number;
	/** Skips the signals at `from` whose id is not after it: the cursor of a window cut at one instant. */
	afterId?: string;
	/** Epoch milliseconds, exclusive. */
	to: number;
	limit: number;
}

/** Signal persistence (MySQL `signals`, migration 006). */
export interface SignalStorePort {
	/** Stores the signals; one already stored (same id) is left as it was, unless `restate`: then its payload, ingestion date and confidence are replaced. */
	save(signals: readonly Signal[], restate?: boolean): Promise<void>;
	/** Per source: epoch ms of its newest `ingested_at` and of its newest source-dated `observed_at` among those ingested in the 31 days before it (null: none). */
	newestBySource(): Promise<
		Map<string, { ingestedAt: number; observedAt: number | null }>
	>;
	/** Signals of the asset and of its sector and areas observed in [from, to), oldest first, at most `limit`. */
	findForAsset(query: AssetSignalsQuery): Promise<Signal[]>;
}
