import {
	afterAll,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

describe("env", () => {
	const OldEnv = process.env;

	beforeEach(() => {
		jest.resetModules();
		process.env = {
			...OldEnv,
			TLS_KEY_PATH: "/certs/key.pem",
			TLS_CERT_PATH: "/certs/cert.pem",
			TLS_CA_PATH: "/certs/ca.pem",
		};
	});

	afterAll(() => {
		process.env = OldEnv;
	});

	const loadEnv = (): Record<string, unknown> =>
		require("../../src/infrastructure/config/env").ENV;

	it("applies defaults when no env vars are set", () => {
		delete process.env.NODE_ENV;

		expect(loadEnv()).toMatchObject({
			PORT: 3000,
			NODE_ENV: "development",
			LOG_LEVEL: "info",
			RATE_LIMIT_WINDOW_MS: 60000,
			RATE_LIMIT_MAX: 100,
			CACHE_TTL_MS: 30000,
			AUTH_TOKEN_HEADER: "x-api-key",
			AUTH_TOKENS: "",
			PROXY_TIMEOUT_MS: 10000,
		});
	});

	it("coerces string env vars to numbers and keeps AUTH_TOKENS", () => {
		Object.assign(process.env, {
			PORT: "8448",
			RATE_LIMIT_WINDOW_MS: "30000",
			CACHE_TTL_MS: "5000",
			PROXY_TIMEOUT_MS: "5000",
			AUTH_TOKENS: "a:read:tok1,b:read:tok2",
		});

		expect(loadEnv()).toMatchObject({
			PORT: 8448,
			RATE_LIMIT_WINDOW_MS: 30000,
			CACHE_TTL_MS: 5000,
			PROXY_TIMEOUT_MS: 5000,
			AUTH_TOKENS: "a:read:tok1,b:read:tok2",
		});
	});

	describe("in production", () => {
		const STRONG_KEY = "ops:read:0123456789abcdef0123456789abcdef";

		beforeEach(() => {
			process.env.NODE_ENV = "production";
			process.env.AUTH_TOKENS = STRONG_KEY;
		});

		/** The validation issues logged by a refused start. */
		function refusal(): string {
			const logged = jest.spyOn(console, "error").mockImplementation(() => {});
			expect(loadEnv).toThrow("Environment validation failed");
			const issues = JSON.stringify(logged.mock.calls);
			logged.mockRestore();
			return issues;
		}

		it("accepts configured API keys", () => {
			expect(loadEnv().AUTH_TOKENS).toBe(STRONG_KEY);
		});

		it.each(["", " , "])("refuses to start with AUTH_TOKENS=%j", (tokens) => {
			process.env.AUTH_TOKENS = tokens;
			expect(refusal()).toContain("AUTH_TOKENS cannot be empty in production");
		});

		it("refuses to start with a malformed API key, without logging its secret", () => {
			process.env.AUTH_TOKENS = "ops:admin:top-secret-value";
			const issues = refusal();
			expect(issues).toContain("scopes must be among read");
			expect(issues).not.toContain("top-secret-value");
		});

		it.each([
			["production", "ops:read:abc"],
			["production", "ops:read:change-me-0123456789abcdef0123456789abcdef"],
			["staging", "ops:read:abc"],
		])(
			"refuses a weak API key secret in %s without logging it: %#",
			(nodeEnv, entry) => {
				process.env.NODE_ENV = nodeEnv;
				process.env.AUTH_TOKENS = entry;
				const issues = refusal();
				expect(issues).toContain("secret");
				expect(issues).not.toContain(entry.slice(entry.lastIndexOf(":") + 1));
			}
		);

		it.each(["development", "test"])(
			"accepts a weak secret in %s",
			(nodeEnv) => {
				process.env.NODE_ENV = nodeEnv;
				process.env.AUTH_TOKENS = "ops:read:abc";
				expect(loadEnv().AUTH_TOKENS).toBe("ops:read:abc");
			}
		);
	});
});
