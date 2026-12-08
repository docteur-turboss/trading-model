import { TradingSymbol } from "@trading-model/primitives/primitives";
import { sleep } from "@trading-model/primitives/sleep";
import type { LeaseApi } from "@trading-model/runtime-http/kubernetes-lease";
import {
	type LeaderJob,
	Leadership,
	SOLE_INSTANCE_LEASE,
} from "@trading-model/runtime-http/leadership";
import { logger } from "@trading-model/runtime-http/logger";
import { SignalCronScheduler } from "../adapters/inbound/cron/signal.cron";
import { createBinanceClient } from "../adapters/outbound/binance/binance.client";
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
import type { WorkerOrchestratorDeps } from "../application/worker-orchestrator";
import { DATABASE } from "./db";
import { COLLECTOR_LEADER } from "./metrics";
import { SIGNAL_REGISTRY } from "./signal-registry";

/**
 * Annotations of the collector Lease holding the ban deadlines. One per
 * quarantine table: each `save` rewrites its whole value.
 */
const QUARANTINE_ANNOTATION = "trading-model/source-quarantine";
const SIGNAL_QUARANTINE_ANNOTATION = "trading-model/signal-quarantine";

/** Market data persistence use case backed by the MySQL repository. */
export const MarketDataPersister = createMarketDataPersister({
	insertCandles: (data) => insertCandles(DATABASE, data),
	insertOrderBook: (data) => insertOrderBook(DATABASE, [data]),
	insertTicker: (data) => insertTicker(DATABASE, data),
});

/**
 * Wires the scrape cycle: market data source and MySQL persistence.
 * Lazy: the source is only needed on the collector.
 */
async function createWorkerOrchestratorDeps(
	store?: QuarantineStore
): Promise<WorkerOrchestratorDeps & { source: { restore(): Promise<void> } }> {
	const { BinanceMarketDataSource } = await import(
		"../adapters/outbound/binance/binance-market-data-source.js"
	);
	const { httpClients } = await import("./http.js");
	return {
		source: new BinanceMarketDataSource(
			createBinanceClient(httpClients.binance),
			store
		),
		persist: (snapshot) => MarketDataPersister.persist(snapshot),
		lastCandle: (series) => lastCandle(DATABASE, series),
	};
}

export interface ScrapeSchedulerSettings {
	/** Cron expression of the scrape cycle. */
	SCRAPE_INTERVAL: string;
	SYMBOLS_TO_TRACK: string[];
	/** False on HTTP-only replicas: a single collector instance runs the cron. */
	SCRAPE_SCHEDULER_ENABLED: boolean;
}

/**
 * Builds the scrape cron, or null when this instance does not collect
 * (scheduler disabled, or no symbol tracked — the latter logged as a warning).
 * Lazy: the cron pulls in node-cron and the worker pipeline only when needed.
 */
export async function createScrapeScheduler(
	settings: ScrapeSchedulerSettings,
	store?: QuarantineStore
): Promise<LeaderJob | null> {
	if (!settings.SCRAPE_SCHEDULER_ENABLED) {
		logger.info(
			"Scrape scheduler disabled (SCRAPE_SCHEDULER_ENABLED=false): serving HTTP only"
		);
		return null;
	}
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
	const [{ ScrapeCronOrchestrator }, deps] = await Promise.all([
		import("../adapters/inbound/cron/scrape.cron.js"),
		createWorkerOrchestratorDeps(store),
	]);
	const cron = new ScrapeCronOrchestrator({
		schedule: settings.SCRAPE_INTERVAL,
		symbols,
		deps,
	});
	if (!store) {
		return cron;
	}
	return startAfterRestore(cron, () => deps.source.restore());
}

export interface SignalSchedulerSettings {
	/** Signals are collected where the scrape cron runs: once, on the collector. */
	SCRAPE_SCHEDULER_ENABLED: boolean;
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
	if (!settings.SCRAPE_SCHEDULER_ENABLED) {
		return null;
	}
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
	if (!quarantineStore) {
		return cron;
	}
	return startAfterRestore(cron, () => collector.restore());
}

export interface CollectorSettings
	extends ScrapeSchedulerSettings,
		SignalSchedulerSettings {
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
	let leaseApi: LeaseApi | undefined;
	let store: QuarantineStore | undefined;
	let signalStore: QuarantineStore | undefined;
	const leaseModule = settings.COLLECTOR_LEASE_NAME
		? await import("@trading-model/runtime-http/kubernetes-lease")
		: undefined;
	if (leaseModule) {
		const { kubernetesLeaseApi, leaseAnnotation } = leaseModule;
		leaseApi = kubernetesLeaseApi(settings.COLLECTOR_LEASE_NAME);
		const storeIn = (annotation: string) =>
			jsonQuarantineStore(leaseAnnotation(leaseApi as LeaseApi, annotation));
		store = storeIn(QUARANTINE_ANNOTATION);
		signalStore = storeIn(SIGNAL_QUARANTINE_ANNOTATION);
	}
	const schedulers = [
		await createScrapeScheduler(settings, store),
		createSignalScheduler(settings, signalStore),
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
	let lease: ConstructorParameters<typeof Leadership>[0] = SOLE_INSTANCE_LEASE;
	if (leaseModule) {
		logger.info("Collector leader election enabled", {
			lease: settings.COLLECTOR_LEASE_NAME,
			identity: settings.INSTANCE_ID,
		});
		lease = new leaseModule.KubernetesLease(
			settings.INSTANCE_ID,
			leaseApi as LeaseApi
		);
	}
	return new Leadership(
		lease,
		collection,
		(leader) => COLLECTOR_LEADER.set(leader),
		"Collector"
	);
}
