import type {
	DataSource,
	TradingSymbol,
} from "@trading-model/primitives/primitives";
import type {
	MarketDataSnapshot,
	SnapshotRequest,
} from "../market-data-snapshot";

/**
 * A market data provider (Binance today, see ADR-0026). Adding a source means
 * adding an adapter implementing this port; the scrape cycle does not change.
 */
export interface MarketDataSourcePort {
	readonly id: DataSource;
	/** Called once per cycle before its snapshots: lets a source fetch in one request what every symbol shares. */
	beginCycle?(symbols: TradingSymbol[], signal?: AbortSignal): void;
	/** Called once the snapshot of `symbol` is persisted: a source may then advance its own fetch cursor. */
	confirm?(symbol: TradingSymbol): void;
	fetchSnapshot(request: SnapshotRequest): Promise<MarketDataSnapshot>;
}
