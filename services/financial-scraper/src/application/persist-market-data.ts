/** Persists the parts of a market data snapshot in parallel; throws one aggregated error if any part fails. */

import {
	CANDLES_PERSISTED_TOTAL,
	TICKERS_PERSISTED_TOTAL,
} from "../config/metrics";
import type { MarketDataSnapshot } from "../domain/market-data-snapshot";
import type { MarketDataRepositoryPort } from "../domain/ports/market-data-repository.port";

export function createMarketDataPersister(
	repository: MarketDataRepositoryPort
) {
	return {
		async persist(payload: MarketDataSnapshot): Promise<void> {
			const { candles, orderBook, ticker24h, tradeBars } = payload;
			const results = await Promise.allSettled([
				candles?.length &&
					(async () => {
						await repository.insertCandles(candles);
						for (const { symbol } of candles) {
							CANDLES_PERSISTED_TOTAL.inc({ symbol });
						}
					})(),
				orderBook && repository.insertOrderBook(orderBook),
				ticker24h?.length &&
					(async () => {
						await repository.insertTicker(ticker24h);
						TICKERS_PERSISTED_TOTAL.inc(ticker24h.length);
					})(),
				tradeBars?.length && repository.insertTradeBars(tradeBars),
			]);

			const failures = results.filter(
				(item): item is PromiseRejectedResult => item.status === "rejected"
			);
			if (failures.length > 0) {
				const errors = failures.map(
					({ reason }) => reason?.message ?? String(reason)
				);
				throw new Error(
					`Market data persist failed (${failures.length} type(s)): ${errors.join("; ")}`,
					{ cause: failures.map(({ reason }) => reason) }
				);
			}
		},
	};
}
