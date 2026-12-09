import { TradingSymbol } from "@trading-model/primitives/primitives";
import { sleep } from "@trading-model/primitives/sleep";
import type { LeaseApi } from "@trading-model/runtime-http/kubernetes-lease";
import {
	type LeaderJob,
	Leadership,
	SOLE_INSTANCE_LEASE,
} from "@trading-model/runtime-http/leadership";
import { logger } from "@trading-model/runtime-http/logger";
import { ScrapeCronOrchestrator } from "../adapters/inbound/cron/scrape.cron";
import { SignalCronScheduler } from "../adapters/inbound/cron/signal.cron";
import { createBinanceClient } from "../adapters/outbound/binance/binance.client";
import { BinanceMarketDataSource } from "../adapters/outbound/binance/binance-market-data-source";
import {
	insertCandles,
	lastCandle,
} from "../adapters/outbound/persistence/schema/candles.schema";
import { insertOrderBook } from "../adapters/outbound/persistence/schema/order-book.schema";
import { insertTicker } from "../adapters/outbound/persistence/schema/ticker24h.schema";
import { createMySqlSignalDocumentStore } from "../adapters/outbound/persistence/signal-document-store";
import { createMySqlSignalStore } from "../adapters/outbound/persistence/signal-store";
import { createProtocolWorkers } from "../adapters/outbound/signal-sources/protocol-workers";
import { SOURCE_ADAPTERS } from "../adapters/outbound/signal-sources/source-adapters";
import { createMarketDataPersister } from "../application/persist-market-data";
import {
	isUsableContact,
	recordSourceTerms,
	restoreFreshness,
	SignalCollector,
	scheduledSources,
	signalUserAgent,
	zeroCollectionFailures,
} from "../application/signal-collector";
import {
	jsonQuarantineStore,
	type QuarantineStore,
	startAfterRestore,
} from "../application/source-quarantine";
import { DATABASE } from "./db";
import { httpClients } from "./http";
import { COLLECTOR_LEADER } from "./metrics";
import { SIGNAL_REGISTRY } from "./signal-registry";

/**
 * Annotations of the collector Lease holding the ban deadlines. One per
 * quarantine table: each `save` rewrites its whole value.
 */
const QUARANTINE_ANNOTATION = "trading-model/source-quarantine";
const SIGNAL_QUARANTINE_ANNOTATION = "trading-model/signal-quarantine";

export interface ScrapeSchedulerSettings {
	SCRAPE_INTERVAL: string;
	SYMBOLS_TO_TRACK: string[];
}

export function createScrapeScheduler(
	settings: ScrapeSchedulerSettings,
	store?: QuarantineStore
): LeaderJob | null {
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
		store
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
			}).persist,
			lastCandle: (series) => lastCandle(DATABASE, series),
		},
	});
	return store ? startAfterRestore(cron, () => source.restore()) : cron;
}

export interface SignalSchedulerSettings {
	SIGNAL_COLLECTION_ENABLED: boolean;
	/** Empty: no contact in the User-Agent (SEC EDGAR then answers 403). */
	SIGNAL_CONTACT_EMAIL: string;
	/** Comma-separated ids of non-commercial sources the operator accepted (ADR-0075). */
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
): LeaderJob | null {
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
	const collector = new SignalCollector({
		workers: createProtocolWorkers(
			signalUserAgent(contact),
			SIGNAL_REGISTRY.sources
		),
		adapters: SOURCE_ADAPTERS,
		assets: SIGNAL_REGISTRY.assets,
		store,
		documents: createMySqlSignalDocumentStore(DATABASE),
		now: Date.now,
		sleep,
		quarantineStore,
	});
	recordSourceTerms(SIGNAL_REGISTRY.sources, {
		active: sources,
		accepted: settings.SIGNAL_NON_COMMERCIAL_ACCEPTED,
		production: settings.NODE_ENV === "production",
	});
	zeroCollectionFailures(sources);
	restoreFreshness(sources, store, Date.now()).catch((err) =>
		logger.error("Signal freshness gauges not restored from MySQL", {
			error: err,
		})
	);
	const cron = new SignalCronScheduler(sources, collector);
	return quarantineStore
		? startAfterRestore(cron, () => collector.restore())
		: cron;
}

export interface CollectorSettings
	extends ScrapeSchedulerSettings,
		SignalSchedulerSettings {
	/** False on HTTP-only replicas: a single collector instance runs the crons. */
	SCRAPE_SCHEDULER_ENABLED: boolean;
	/** Empty: no election, this instance collects. */
	COLLECTOR_LEASE_NAME: string;
	/** Holder identity in the Lease (the pod name in Kubernetes). */
	INSTANCE_ID: string;
}

/**
 * The scrape and signal crons behind the collector leadership (ADR-0057):
 * they run only while this instance holds the Lease COLLECTOR_LEASE_NAME, or
 * always without one. Null when this instance collects nothing.
 */
export async function createCollector(
	settings: CollectorSettings
): Promise<Leadership | null> {
	if (!settings.SCRAPE_SCHEDULER_ENABLED) {
		return null; // no lease is read on an HTTP-only replica
	}
	const leaseModule = settings.COLLECTOR_LEASE_NAME
		? await import("@trading-model/runtime-http/kubernetes-lease")
		: undefined;
	const leaseApi = leaseModule?.kubernetesLeaseApi(
		settings.COLLECTOR_LEASE_NAME
	);
	const storeIn = (annotation: string) =>
		leaseModule &&
		jsonQuarantineStore(
			leaseModule.leaseAnnotation(leaseApi as LeaseApi, annotation)
		);
	const schedulers = [
		createScrapeScheduler(settings, storeIn(QUARANTINE_ANNOTATION)),
		createSignalScheduler(settings, storeIn(SIGNAL_QUARANTINE_ANNOTATION)),
	].filter((scheduler) => scheduler !== null);
	if (schedulers.length === 0) {
		return null;
	}
	const collection = {
		start: () => {
			for (const scheduler of schedulers) {
				scheduler.start();
			}
		},
		stop: async () => {
			await Promise.all(schedulers.map((scheduler) => scheduler.stop()));
		},
	};
	if (leaseModule) {
		logger.info("Collector leader election enabled", {
			lease: settings.COLLECTOR_LEASE_NAME,
			identity: settings.INSTANCE_ID,
		});
	}
	return new Leadership(
		leaseModule
			? new leaseModule.KubernetesLease(
					settings.INSTANCE_ID,
					leaseApi as LeaseApi
				)
			: SOLE_INSTANCE_LEASE,
		collection,
		(leader) => COLLECTOR_LEADER.set(leader),
		"Collector"
	);
}
