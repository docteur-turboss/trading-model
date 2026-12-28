import { TradingSymbol } from "@trading-model/primitives/primitives";
import { sleep } from "@trading-model/primitives/sleep";
import { logger } from "@trading-model/runtime-http/logger";
import { ScrapeCronOrchestrator } from "../adapters/inbound/cron/scrape.cron";
import { SignalCronScheduler } from "../adapters/inbound/cron/signal.cron";
import { createBinanceClient } from "../adapters/outbound/binance/binance.client";
import {
	BAN_BACKOFF_BASE_MS,
	BinanceMarketDataSource,
} from "../adapters/outbound/binance/binance-market-data-source";
import { createMySqlQuarantineStore } from "../adapters/outbound/persistence/quarantine-store";
import {
	insertCandles,
	lastCandle,
} from "../adapters/outbound/persistence/schema/candles.schema";
import { insertOrderBook } from "../adapters/outbound/persistence/schema/order-book.schema";
import { insertTicker } from "../adapters/outbound/persistence/schema/ticker24h.schema";
import { insertTradeBars } from "../adapters/outbound/persistence/schema/trade-bars.schema";
import { createMySqlSignalDocumentStore } from "../adapters/outbound/persistence/signal-document-store";
import { createMySqlSignalStore } from "../adapters/outbound/persistence/signal-store";
import { createRestApiWorker } from "../adapters/outbound/signal-sources/rest-api.worker";
import { SOURCE_ADAPTERS } from "../adapters/outbound/signal-sources/source-adapters";
import { createMarketDataPersister } from "../application/persist-market-data";
import { SignalCollector } from "../application/signal-collector";
import {
	isUsableContact,
	recordSourceTerms,
	restoreFreshness,
	scheduledSources,
	signalUserAgent,
	zeroCollectionFailures,
} from "../application/signal-sources-setup";
import {
	type Job,
	SourceQuarantine,
	startAfterRestore,
} from "../application/source-quarantine";
import type { QuarantineStore } from "../domain/ports/quarantine-store.port";
import { DATABASE } from "./db";
import { httpClients } from "./http";
import { SIGNAL_REGISTRY } from "./signal-registry";

export interface ScrapeSchedulerSettings {
	SCRAPE_INTERVAL: string;
	SYMBOLS_TO_TRACK: string[];
}

export function createScrapeScheduler(
	settings: ScrapeSchedulerSettings,
	store?: QuarantineStore
): Job | null {
	const symbols = settings.SYMBOLS_TO_TRACK.map(TradingSymbol.of);
	if (symbols.length === 0) {
		logger.warn(
			"SYMBOLS_TO_TRACK is empty: market data collection is disabled"
		);
		return null;
	}
	logger.info("Market data collection enabled", {
		symbols,
		schedule: settings.SCRAPE_INTERVAL,
	});
	const source = new BinanceMarketDataSource(
		createBinanceClient(httpClients.binance),
		new SourceQuarantine(BAN_BACKOFF_BASE_MS, 1, undefined, store)
	);
	const cron = new ScrapeCronOrchestrator({
		schedule: settings.SCRAPE_INTERVAL,
		symbols,
		deps: {
			source,
			persist: createMarketDataPersister({
				insertCandles: (data) => insertCandles(DATABASE, data),
				insertOrderBook: (data) => insertOrderBook(DATABASE, [data]),
				insertTicker: (data) => insertTicker(DATABASE, data),
				insertTradeBars: (data) => insertTradeBars(DATABASE, data),
			}).persist,
			lastCandle: (series) => lastCandle(DATABASE, series),
		},
	});
	return store ? startAfterRestore(cron, () => source.restore()) : cron;
}

export interface SignalSchedulerSettings {
	SIGNAL_COLLECTION_ENABLED: boolean;
	SIGNAL_CONTACT_EMAIL: string;
	SIGNAL_NON_COMMERCIAL_ACCEPTED: string;
	NODE_ENV: string;
}

/**
 * Builds the cron of the signal registry sources (ADR-0036), or null when
 * this instance does not collect them.
 */
export function createSignalScheduler(
	settings: SignalSchedulerSettings,
	quarantineStore?: QuarantineStore
): Job | null {
	if (!settings.SIGNAL_COLLECTION_ENABLED) {
		logger.info("Signal collection disabled (SIGNAL_COLLECTION_ENABLED=false)");
		return null;
	}
	const contact = settings.SIGNAL_CONTACT_EMAIL;
	if (!isUsableContact(contact)) {
		return null;
	}
	const sources = scheduledSources(SIGNAL_REGISTRY.sources, process.env);
	logger.info("Signal collection enabled", {
		sources: sources.map((source) => source.id),
	});
	const store = createMySqlSignalStore(DATABASE);
	const successStore = createMySqlQuarantineStore(DATABASE, "signals-success");
	const collector = new SignalCollector({
		worker: createRestApiWorker(
			signalUserAgent(contact),
			SIGNAL_REGISTRY.sources.flatMap((source) => source.requests).length
		),
		adapters: SOURCE_ADAPTERS,
		assets: SIGNAL_REGISTRY.assets,
		store,
		documents: createMySqlSignalDocumentStore(DATABASE),
		now: Date.now,
		sleep,
		quarantineStore,
		successStore,
	});
	recordSourceTerms(SIGNAL_REGISTRY.sources, {
		active: sources,
		accepted: settings.SIGNAL_NON_COMMERCIAL_ACCEPTED,
		production: settings.NODE_ENV === "production",
	});
	zeroCollectionFailures(sources);
	restoreFreshness(sources, store, Date.now(), successStore).catch((err) =>
		logger.error("Signal freshness gauges not restored from MySQL", {
			error: err,
		})
	);
	const cron = new SignalCronScheduler(sources, collector);
	return quarantineStore
		? startAfterRestore(cron, () => collector.restore())
		: cron;
}

export type CollectorSettings = ScrapeSchedulerSettings &
	SignalSchedulerSettings;

/**
 * The scrape and signal crons, each started once its ban deadlines are read
 * back from MySQL. One pod runs them (Deployment strategy Recreate). Null when
 * this instance collects nothing.
 */
export function createCollector(settings: CollectorSettings): Job | null {
	const schedulers = [
		createScrapeScheduler(
			settings,
			createMySqlQuarantineStore(DATABASE, "binance")
		),
		createSignalScheduler(
			settings,
			createMySqlQuarantineStore(DATABASE, "signals")
		),
	].filter((scheduler) => scheduler !== null);
	if (schedulers.length === 0) {
		return null;
	}
	return {
		start: () => {
			for (const scheduler of schedulers) {
				scheduler.start();
			}
		},
		stop: async () => {
			await Promise.all(schedulers.map((scheduler) => scheduler.stop()));
		},
	};
}
