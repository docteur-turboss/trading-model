import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

const ORIGINAL_ENV = { ...process.env };
const REQUIRED = {
	NODE_ENV: "test",
	PORT: "3000",
	TLS_KEY_PATH: "/etc/tls/key.pem",
	TLS_CERT_PATH: "/etc/tls/cert.pem",
	TLS_CA_PATH: "/etc/tls/ca.pem",
	LOG_LEVEL: "debug",
	APP_VERSION: "1.0.0",
	SERVICE_NAME: "financial-scraper",
	INSTANCE_ID: "instance-1",
};

/** ENV as parsed from the required variables plus `vars` (undefined: unset). */
function load(vars: Record<string, string | undefined> = {}) {
	jest.resetModules();
	process.env = { ...ORIGINAL_ENV, ...REQUIRED, ...vars };
	for (const [name, value] of Object.entries(vars)) {
		if (value === undefined) {
			delete process.env[name];
		}
	}
	return require("../../../../src/infrastructure/config/env").ENV;
}

describe("env", () => {
	let consoleSpy: ReturnType<typeof jest.spyOn>;
	beforeEach(() => {
		consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		consoleSpy.mockRestore();
		process.env = ORIGINAL_ENV;
	});

	it("should default every optional variable", () => {
		const env = load({ LOG_LEVEL: undefined, PORT: undefined });

		expect(env).toMatchObject({
			LOG_LEVEL: "info",
			PORT: 3000,
			BINANCE_BASE_URL: "https://api.binance.com",
			SYMBOLS_TO_TRACK: [],
			SCRAPE_INTERVAL: "*/1 * * * *",
			SCRAPE_SCHEDULER_ENABLED: true,
			SIGNAL_COLLECTION_ENABLED: true,
			SIGNAL_CONTACT_EMAIL: "",
		});
		expect(env).not.toHaveProperty("BINANCE_API_KEY");
		expect(env).not.toHaveProperty("BINANCE_API_SECRET");
	});

	it("should export the provided values", () => {
		expect(
			load({
				SCRAPE_INTERVAL: "*/5 * * * *",
				BINANCE_BASE_URL: "http://binance-stub:8080",
				SCRAPE_SCHEDULER_ENABLED: "false",
				// CI
				SIGNAL_COLLECTION_ENABLED: "false",
				SIGNAL_CONTACT_EMAIL: " ops@acme.example ",
			})
		).toMatchObject({
			NODE_ENV: "test",
			PORT: 3000,
			LOG_LEVEL: "debug",
			SERVICE_NAME: "financial-scraper",
			INSTANCE_ID: "instance-1",
			SCRAPE_INTERVAL: "*/5 * * * *",
			BINANCE_BASE_URL: "http://binance-stub:8080",
			SCRAPE_SCHEDULER_ENABLED: false,
			SIGNAL_COLLECTION_ENABLED: false,
			SIGNAL_CONTACT_EMAIL: "ops@acme.example",
		});
	});

	// Compose passes `${SIGNAL_CONTACT_EMAIL:-}`: an unset variable arrives empty.
	// A bad contact is checked by createSignalScheduler: it must not stop the service.
	it.each(["", "automated news analysis"])(
		"should start with SIGNAL_CONTACT_EMAIL %j",
		(value) => {
			expect(load({ SIGNAL_CONTACT_EMAIL: value }).SIGNAL_CONTACT_EMAIL).toBe(
				value
			);
		}
	);

	it.each([
		["a JSON array", '["BTCUSDT","ETHUSDT"]', ["BTCUSDT", "ETHUSDT"]],
		["a CSV list", "BTCUSDT, ETHUSDT", ["BTCUSDT", "ETHUSDT"]],
		["CSV duplicates", "ETHUSDT,BTCUSDT,ETHUSDT", ["ETHUSDT", "BTCUSDT"]],
		[
			"JSON duplicates",
			'["ETHUSDT","BTCUSDT","ETHUSDT"]',
			["ETHUSDT", "BTCUSDT"],
		],
		["an empty value", "", []],
	])("should parse SYMBOLS_TO_TRACK with %s", (_label, value, expected) => {
		expect(load({ SYMBOLS_TO_TRACK: value }).SYMBOLS_TO_TRACK).toEqual(
			expected
		);
	});

	it.each([
		["INSTANCE_ID", undefined],
		["SCRAPE_INTERVAL", "bad"],
		["BINANCE_BASE_URL", "not-a-url"],
		["SYMBOLS_TO_TRACK", '["BTCUSDT"'],
		["SYMBOLS_TO_TRACK", '{"key":"value"}'],
		["SYMBOLS_TO_TRACK", '["BTCUSDT",42]'],
		["SYMBOLS_TO_TRACK", "btcusdt"],
		["SYMBOLS_TO_TRACK", "BTCUSDT,,ETHUSDT"],
	])("should throw naming %s when it is %j", (name, value) => {
		expect(() => load({ [name]: value })).toThrow();
		expect(consoleSpy.mock.calls.flat().join(" ")).toContain(name);
	});

	it("should throw on validation failure when required vars missing", () => {
		jest.resetModules();
		process.env = {};

		expect(() =>
			require("../../../../src/infrastructure/config/env")
		).toThrow();
	});

	it("should refuse binance.vision in production only (ADR-0077)", () => {
		const vision = "https://data-api.binance.vision";
		expect(load({ BINANCE_BASE_URL: vision }).BINANCE_BASE_URL).toBe(vision);
		expect(() =>
			load({ BINANCE_BASE_URL: vision, NODE_ENV: "production" })
		).toThrow();
		expect(load({ NODE_ENV: "production" }).BINANCE_BASE_URL).toBe(
			"https://api.binance.com"
		);
	});
});
