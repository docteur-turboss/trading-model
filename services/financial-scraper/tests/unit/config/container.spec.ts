import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const MOCK_CRON_CONSTRUCTOR = jest.fn((config: unknown) => ({
	config,
	start: jest.fn<(...args: any[]) => any>(),
	stop: jest.fn(async () => undefined),
}));

const MOCK_RESTORE = jest.fn<() => Promise<void>>();

const MOCK_LOGGER = {
	info: jest.fn<(...args: any[]) => any>(),
	warn: jest.fn<(...args: any[]) => any>(),
	error: jest.fn<(...args: any[]) => any>(),
};

jest.mock("@trading-model/runtime-http/logger", () => ({
	logger: MOCK_LOGGER,
}));

jest.mock("../../../src/adapters/inbound/cron/scrape.cron", () => ({
	ScrapeCronOrchestrator: MOCK_CRON_CONSTRUCTOR,
}));

// The real adapter would load the HTTP client.
jest.mock(
	"../../../src/adapters/outbound/binance/binance-market-data-source",
	() => ({
		BinanceMarketDataSource: jest.fn((..._args: any[]) => ({
			id: "binance",
			restore: MOCK_RESTORE,
		})),
	})
);

jest.mock("../../../src/adapters/outbound/persistence/signal-store", () => ({
	createMySqlSignalStore: () => ({
		kind: "mysql-signals",
		newestBySource: async () => new Map(),
	}),
}));
jest.mock("../../../src/config/db", () => ({ DATABASE: {} }));
jest.mock("../../../src/config/http", () => ({ httpClients: { binance: {} } }));
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => MOCK_LOGGER,
}));

const MOCK_LEASE_API = jest.fn((name: string) => ({ name }));
jest.mock("@trading-model/runtime-http/kubernetes-lease", () => ({
	KubernetesLease: jest.fn((identity: string, api: unknown) => ({
		identity,
		api,
	})),
	kubernetesLeaseApi: MOCK_LEASE_API,
	leaseAnnotation: jest.fn(() => ({ get: jest.fn(), set: jest.fn() })),
}));

import { Leadership } from "@trading-model/runtime-http/leadership";
import { SignalCronScheduler } from "../../../src/adapters/inbound/cron/signal.cron";
import {
	createCollector,
	createScrapeScheduler,
	createSignalScheduler,
} from "../../../src/config/container";

const SCRAPING = {
	SCRAPE_INTERVAL: "*/1 * * * *",
	SYMBOLS_TO_TRACK: ["BTCUSDT"],
	SCRAPE_SCHEDULER_ENABLED: true,
};
const STORE = { load: async () => ({}), save: async () => undefined };

describe("config/container — createScrapeScheduler", () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it.each([
		[
			"the scheduler is disabled",
			{ SCRAPE_SCHEDULER_ENABLED: false },
			"info" as const,
			"SCRAPE_SCHEDULER_ENABLED=false",
		],
		[
			"no symbol is tracked",
			{ SYMBOLS_TO_TRACK: [] as string[] },
			"warn" as const,
			"market data collection is disabled",
		],
	])(
		"should return null and say so when %s",
		async (_label, overrides, level, message) => {
			const scheduler = await createScrapeScheduler({
				...SCRAPING,
				...overrides,
			});

			expect(scheduler).toBeNull();
			expect(MOCK_CRON_CONSTRUCTOR).not.toHaveBeenCalled();
			expect(MOCK_LOGGER[level]).toHaveBeenCalledWith(
				expect.stringContaining(message)
			);
		}
	);

	it("starts the cron only once the ban deadline is read back", async () => {
		let restored = () => {};
		MOCK_RESTORE.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				restored = resolve;
			})
		);
		const scheduler = await createScrapeScheduler(SCRAPING, STORE);
		const cron = MOCK_CRON_CONSTRUCTOR.mock.results[0].value as {
			start: jest.Mock;
		};

		scheduler?.start();
		expect(cron.start).not.toHaveBeenCalled();
		restored();
		await new Promise(setImmediate);
		expect(cron.start).toHaveBeenCalledTimes(1);
	});
});

describe("config/container — createSignalScheduler", () => {
	const ENABLED = {
		SCRAPE_SCHEDULER_ENABLED: true,
		SIGNAL_COLLECTION_ENABLED: true,
		SIGNAL_CONTACT_EMAIL: "ops@example.org",
		SIGNAL_NON_COMMERCIAL_ACCEPTED: "",
		NODE_ENV: "test",
	};

	beforeEach(() => {
		jest.clearAllMocks();
	});

	it("collects nothing on an HTTP-only replica", () => {
		expect(
			createSignalScheduler({ ...ENABLED, SCRAPE_SCHEDULER_ENABLED: false })
		).toBeNull();
	});

	it("collects nothing when signal collection is off (CI)", () => {
		expect(
			createSignalScheduler({ ...ENABLED, SIGNAL_COLLECTION_ENABLED: false })
		).toBeNull();
		expect(MOCK_LOGGER.info).toHaveBeenCalledWith(
			expect.stringContaining("SIGNAL_COLLECTION_ENABLED=false")
		);
	});

	it("collects no signal with a contact that is no e-mail", () => {
		expect(
			createSignalScheduler({
				...ENABLED,
				SIGNAL_CONTACT_EMAIL: "automated news analysis",
			})
		).toBeNull();
		expect(MOCK_LOGGER.error).toHaveBeenCalledWith(
			expect.stringContaining("SIGNAL_CONTACT_EMAIL")
		);
	});

	it("starts the signal cron only once the quarantines are read back", async () => {
		const start = jest
			.spyOn(SignalCronScheduler.prototype, "start")
			.mockImplementation(() => {});
		createSignalScheduler(ENABLED, STORE)?.start();
		expect(start).not.toHaveBeenCalled();
		await new Promise(setImmediate);
		expect(start).toHaveBeenCalledTimes(1);
		start.mockRestore();
	});

	it("schedules the registry sources on the collector", () => {
		const scheduler = createSignalScheduler(ENABLED);

		expect(scheduler).toBeInstanceOf(SignalCronScheduler);
		expect(MOCK_LOGGER.info).toHaveBeenCalledWith("Signal collection enabled", {
			sources: [
				"ecb-aaa-yield-10y",
				"treasury-par-yield-curve",
				"ecb-hicp-annual-rate",
				"ecb-deposit-facility-rate",
				"ecb-euro-reference-rates",
				"sec-edgar-eps-diluted",
				"sec-edgar-revenue",
				"sec-edgar-core-facts",
				"cftc-cot-legacy",
				"nws-kansas-wheat-belt",
				"nasa-power-crop-regions",
				"wikipedia-pageviews",
				"federal-register-documents",
				"eurostat-house-price-index",
				"eurostat-hicp-inflation",
				"eurostat-unemployment",
				"dvf-commune-sales",
				"federal-reserve-press-releases",
			],
		});
	});
});

describe("config/container — createCollector", () => {
	const COLLECTING = {
		...SCRAPING,
		SIGNAL_COLLECTION_ENABLED: false,
		SIGNAL_CONTACT_EMAIL: "",
		SIGNAL_NON_COMMERCIAL_ACCEPTED: "",
		NODE_ENV: "test",
		COLLECTOR_LEASE_NAME: "",
		INSTANCE_ID: "pod-a",
	};

	beforeEach(() => {
		jest.clearAllMocks();
	});

	it("returns null on an HTTP-only replica: no lease is even read", async () => {
		await expect(
			createCollector({
				...COLLECTING,
				SCRAPE_SCHEDULER_ENABLED: false,
				COLLECTOR_LEASE_NAME: "lease",
			})
		).resolves.toBeNull();
		expect(MOCK_LEASE_API).not.toHaveBeenCalled();
	});

	it("collects without election when no lease is named", async () => {
		const collector = await createCollector(COLLECTING);
		expect(collector).toBeInstanceOf(Leadership);
		expect(MOCK_LEASE_API).not.toHaveBeenCalled();
	});

	it("elects through the named Kubernetes Lease, as INSTANCE_ID", async () => {
		const collector = await createCollector({
			...COLLECTING,
			COLLECTOR_LEASE_NAME: "financial-scraper-collector",
		});
		expect(collector).toBeInstanceOf(Leadership);
		expect(MOCK_LEASE_API).toHaveBeenCalledWith("financial-scraper-collector");
		expect(MOCK_LOGGER.info).toHaveBeenCalledWith(
			"Collector leader election enabled",
			{
				lease: "financial-scraper-collector",
				identity: "pod-a",
			}
		);
	});
});
