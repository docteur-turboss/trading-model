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
	return require("../../../../src/config/env").ENV;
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
			SIGNAL_COLLECTION_ENABLED: true,
			SIGNAL_CONTACT_EMAIL: "",
		});
		expect(env).not.toHaveProperty("BINANCE_API_KEY");
		expect(env).not.toHaveProperty("BINANCE_API_SECRET");
	});

	it("should parse SYMBOLS_TO_TRACK as a CSV list without duplicates", () => {
		expect(
			load({ SYMBOLS_TO_TRACK: "BTCUSDT, ETHUSDT,BTCUSDT" }).SYMBOLS_TO_TRACK
		).toEqual(["BTCUSDT", "ETHUSDT"]);
	});

	it.each([
		["INSTANCE_ID", undefined],
		["SCRAPE_INTERVAL", "bad"],
		["SCRAPE_INTERVAL", "*/5 * * * *"],
		["BINANCE_BASE_URL", "not-a-url"],
		["SYMBOLS_TO_TRACK", '["BTCUSDT","ETHUSDT"]'],
		["SYMBOLS_TO_TRACK", "BTCUSDT,eth-usdt"],
	])("should throw naming %s when it is %j", (name, value) => {
		expect(() => load({ [name]: value })).toThrow();
		expect(consoleSpy.mock.calls.flat().join(" ")).toContain(name);
	});

	it("should refuse an http BINANCE_BASE_URL with a dotted host in production only", () => {
		const url = "http://api.binance.com";
		expect(load({ BINANCE_BASE_URL: url }).BINANCE_BASE_URL).toBe(url);
		expect(() =>
			load({ BINANCE_BASE_URL: url, NODE_ENV: "production" })
		).toThrow();
		const stub = "http://binance-stub:8080";
		expect(
			load({ BINANCE_BASE_URL: stub, NODE_ENV: "production" }).BINANCE_BASE_URL
		).toBe(stub);
	});

	it("should refuse binance.vision in production only (ADR-0026)", () => {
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
