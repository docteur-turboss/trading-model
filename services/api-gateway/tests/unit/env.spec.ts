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
		require("../../src/config/env").ENV;

	it("applies defaults when no env vars are set", () => {
		delete process.env.NODE_ENV;

		expect(loadEnv()).toMatchObject({
			PORT: 3000,
			NODE_ENV: "development",
			LOG_LEVEL: "info",
			RATE_LIMIT_WINDOW_MS: 60000,
			RATE_LIMIT_MAX: 100,
			AUTH_TOKENS: "",
			PROXY_TIMEOUT_MS: 10000,
		});
	});

	describe("in production", () => {
		const STRONG_KEY = "op-01:read:0123456789abcdef0123456789abcdef";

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

		it("warns once per old-form key name, never logging the secret", () => {
			const secret = "0123456789abcdef".repeat(3);
			process.env.AUTH_TOKENS = `ops:read:${secret},owner:risk:rearm:${secret},op-01:read:${secret},svc-e2e:read:${secret}`;
			const warned = jest.spyOn(console, "warn").mockImplementation(() => {});

			loadEnv();

			const lines = warned.mock.calls.map(String);
			warned.mockRestore();
			expect(lines).toHaveLength(2);
			expect(lines[0]).toContain("ops");
			expect(lines[1]).toContain("owner");
			expect(lines.join()).not.toContain(secret);
		});

		it.each(["", " , "])("refuses to start with AUTH_TOKENS=%j", (tokens) => {
			process.env.AUTH_TOKENS = tokens;
			expect(refusal()).toContain("AUTH_TOKENS cannot be empty in production");
		});

		it("refuses to start with a malformed API key, without logging its secret", () => {
			process.env.AUTH_TOKENS = "op-01:admin:top-secret-value";
			const issues = refusal();
			expect(issues).toContain("scopes must be among read");
			expect(issues).not.toContain("top-secret-value");
		});

		it.each([
			["production", "op-01:read:abc"],
			["production", "op-01:read:change-me-0123456789abcdef0123456789abcdef"],
			["staging", "op-01:read:abc"],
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
				process.env.AUTH_TOKENS = "op-01:read:abc";
				expect(loadEnv().AUTH_TOKENS).toBe("op-01:read:abc");
			}
		);
	});
});
