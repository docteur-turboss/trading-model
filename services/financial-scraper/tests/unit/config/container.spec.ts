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

const MOCK_STORE = { load: async () => ({}), save: async () => undefined };
jest.mock(
	"../../../src/adapters/outbound/persistence/quarantine-store",
	() => ({ createMySqlQuarantineStore: () => MOCK_STORE })
);

import { SignalCronScheduler } from "../../../src/adapters/inbound/cron/signal.cron";
import {
	createCollector,
	createScrapeScheduler,
	createSignalScheduler,
} from "../../../src/config/container";

const SCRAPING = {
	SCRAPE_INTERVAL: "*/1 * * * *",
	SYMBOLS_TO_TRACK: ["BTCUSDT"],
};

beforeEach(() => {
	jest.clearAllMocks();
});

describe("config/container — createScrapeScheduler", () => {
	it("starts the cron only once the ban deadline is read back", async () => {
		let restored = () => {};
		MOCK_RESTORE.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				restored = resolve;
			})
		);
		const scheduler = createScrapeScheduler(SCRAPING, MOCK_STORE);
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
		SIGNAL_COLLECTION_ENABLED: true,
		SIGNAL_CONTACT_EMAIL: "ops@example.org",
		SIGNAL_NON_COMMERCIAL_ACCEPTED: "",
		NODE_ENV: "test",
	};

	it("collects no signal when SIGNAL_COLLECTION_ENABLED is false", () => {
		expect(
			createSignalScheduler({ ...ENABLED, SIGNAL_COLLECTION_ENABLED: false })
		).toBeNull();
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
		createSignalScheduler(ENABLED, MOCK_STORE)?.start();
		expect(start).not.toHaveBeenCalled();
		await new Promise(setImmediate);
		expect(start).toHaveBeenCalledTimes(1);
		start.mockRestore();
	});
});

describe("config/container — createCollector", () => {
	const COLLECTING = {
		...SCRAPING,
		SIGNAL_COLLECTION_ENABLED: false,
		SIGNAL_CONTACT_EMAIL: "",
		SIGNAL_NON_COMMERCIAL_ACCEPTED: "",
		NODE_ENV: "test",
	};

	it("returns null when it collects nothing", () => {
		expect(createCollector({ ...COLLECTING, SYMBOLS_TO_TRACK: [] })).toBeNull();
	});

	it("starts the crons once their bans are read back, and stops them", async () => {
		MOCK_RESTORE.mockResolvedValueOnce(undefined);
		const collector = createCollector(COLLECTING);
		const cron = MOCK_CRON_CONSTRUCTOR.mock.results[0].value as {
			start: jest.Mock;
			stop: jest.Mock;
		};

		collector?.start();
		await new Promise(setImmediate);
		expect(cron.start).toHaveBeenCalledTimes(1);
		await collector?.stop();
		expect(cron.stop).toHaveBeenCalledTimes(1);
	});
});
