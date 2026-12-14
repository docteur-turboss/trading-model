import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import {
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { toJsonWire } from "@trading-model/runtime-http/json-wire";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import { Router } from "express";
import type { Pool } from "mysql2";
import type { MarketDataPage } from "../../../domain/market-data.types";
import type { SignalRegistry } from "../../../domain/signals";
import {
	selectCandlesBy,
	selectLatestClosedCandles,
} from "../../outbound/persistence/schema/candles.schema";
import { selectOrderBooks } from "../../outbound/persistence/schema/order-book.schema";
import { selectTickerBy } from "../../outbound/persistence/schema/ticker24h.schema";
import { selectTradeBars } from "../../outbound/persistence/schema/trade-bars.schema";
import { createMySqlSignalStore } from "../../outbound/persistence/signal-store";
import {
	encodeCursor,
	MAX_SIGNALS_PER_ANSWER,
	SCRAPER_API,
} from "./api-routes";

function json(body: unknown) {
	return sendResponse(JSON.stringify(body, toJsonWire), HTTP_STATUS.OK);
}

type PageQuery = (page: MarketDataPage) => Promise<PageRow[]>;
interface PageRow {
	id: number;
	timestamp: Date;
}

/**
 * One keyset page (ADR-0054): reads one row more than `limit` to tell whether
 * any are left, and drops the internal `id` from the rows.
 */
async function page(select: PageQuery, { limit, ...window }: MarketDataPage) {
	const found = await select({ ...window, limit: limit + 1 });
	const rows = found.slice(0, limit);
	const last = rows[rows.length - 1];
	const nextCursor =
		found.length > limit && last
			? encodeCursor({ timestamp: last.timestamp.getTime(), id: last.id })
			: null;
	return json({
		rows: rows.map(({ id: _id, ...row }) => row),
		nextCursor,
		truncated: nextCursor !== null,
	});
}

export const FINANCIAL_ROUTES = (
	db: Pool,
	registry: SignalRegistry
): Router => {
	const router = Router();
	mountRoute(router, SCRAPER_API.tickersBySymbol, ({ params, query }) =>
		page((window) => selectTickerBy.symbol(db, params.symbol, window), query)
	);
	mountRoute(router, SCRAPER_API.tickersAt, ({ params, query }) =>
		page((window) => selectTickerBy.at(db, params.timestamp, window), query)
	);
	mountRoute(router, SCRAPER_API.candlesBySymbol, ({ params, query }) =>
		page((window) => selectCandlesBy.symbol(db, params.symbol, window), query)
	);
	mountRoute(
		router,
		SCRAPER_API.orderBooksBySymbol,
		async ({ params, query }) => {
			// Binance, the only collector of books, stores this one series.
			const books = await selectOrderBooks(db, {
				symbol: params.symbol,
				market: MarketType.Crypto,
				source: SourceType.Binance,
				from: query.from,
				to: query.to,
				limit: query.limit + 1,
			});
			return json({
				rows: books
					.slice(0, query.limit)
					.map((book) => ({ ...book, timestamp: new Date(book.timestamp) })),
				truncated: books.length > query.limit,
			});
		}
	);
	mountRoute(
		router,
		SCRAPER_API.tradeBarsBySymbol,
		async ({ params, query }) => {
			// Binance, the only collector of trades, stores this one series.
			const bars = await selectTradeBars(db, {
				symbol: params.symbol,
				market: MarketType.Crypto,
				source: SourceType.Binance,
				from: query.from,
				to: query.to,
				limit: query.limit + 1,
			});
			return json({
				rows: bars
					.slice(0, query.limit)
					.map((bar) => ({ ...bar, timestamp: new Date(bar.timestamp) })),
				truncated: bars.length > query.limit,
			});
		}
	);
	mountRoute(router, SCRAPER_API.candlesLatest, async ({ query }) =>
		json({
			rows: await selectLatestClosedCandles(
				db,
				query.symbols,
				new Date(),
				query
			),
		})
	);
	const signalStore = createMySqlSignalStore(db);
	mountRoute(router, SCRAPER_API.assets, () =>
		sendResponse({ assets: [...registry.assets.values()] }, HTTP_STATUS.OK)
	);
	// Never the key variable (`accessPolicy.auth`).
	mountRoute(router, SCRAPER_API.sources, () =>
		sendResponse(
			{
				sources: registry.sources.map(
					({ id, covers, schedule, reliabilityScore, accessPolicy }) => ({
						id,
						covers,
						schedule,
						reliabilityScore,
						terms: accessPolicy.terms,
						termsUrl: accessPolicy.termsUrl,
						attribution: accessPolicy.attribution,
					})
				),
			},
			HTTP_STATUS.OK
		)
	);
	mountRoute(router, SCRAPER_API.assetSignals, async ({ params, query }) => {
		const asset = registry.assets.get(params.assetId);
		if (!asset) {
			return sendResponse(
				{ error: `Unknown asset ${params.assetId}` },
				HTTP_STATUS.NOT_FOUND
			);
		}
		// One more than an answer holds tells whether the window was cut.
		const signals = await signalStore.findForAsset({
			assetId: asset.id,
			sector: asset.sector,
			areas: asset.areas ?? [],
			dimensions: query.dimension
				? asset.applicableDimensions.filter((name) => name === query.dimension)
				: asset.applicableDimensions,
			sourceId: query.sourceId,
			metric: query.metric,
			from: query.from,
			to: query.to,
			limit: MAX_SIGNALS_PER_ANSWER + 1,
		});
		return sendResponse(
			{
				asset,
				signals: signals.slice(0, MAX_SIGNALS_PER_ANSWER),
				truncated: signals.length > MAX_SIGNALS_PER_ANSWER,
			},
			HTTP_STATUS.OK
		);
	});
	return router;
};
