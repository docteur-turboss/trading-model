import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { Logger, LogLevel } from "@trading-model/runtime-http/logger";
import { register } from "prom-client";

const METHODS = ["debug", "info", "warn", "error"] as const;
type Method = (typeof METHODS)[number];

let spies: Record<Method, jest.SpiedFunction<typeof console.log>>;
beforeEach(() => {
	spies = {} as typeof spies;
	for (const method of METHODS) {
		spies[method] = jest.spyOn(console, method).mockImplementation(() => {});
	}
});
afterEach(() => {
	jest.restoreAllMocks();
});

describe("Logger", () => {
	const logger = new Logger(LogLevel.Debug);

	it.each(METHODS)("writes %s messages", (method) => {
		logger[method]("test");
		expect(spies[method]).toHaveBeenCalledWith(
			expect.stringContaining(`"level":"${method.toUpperCase()}"`)
		);
	});

	it.each([
		["debug", undefined],
		["info", LogLevel.Warn],
		["warn", LogLevel.Error],
		["error", "none" as LogLevel],
	] as const)("drops %s below level %s", (method, level) => {
		new Logger(level)[method]("should not appear");
		expect(spies[method]).not.toHaveBeenCalled();
	});

	it("counts written lines by level, not filtered ones", async () => {
		const count = async (level: string) =>
			(
				await register.getSingleMetric("log_messages_total")?.get()
			)?.values.find((v) => v.labels.level === level)?.value ?? 0;
		const [errors, debugs] = [await count("error"), await count("debug")];
		const warnLogger = new Logger(LogLevel.Warn);
		warnLogger.error("boom");
		warnLogger.debug("dropped");
		expect(await count("error")).toBe(errors + 1);
		expect(await count("debug")).toBe(debugs);
	});

	const written = (context: Record<string, unknown>) => {
		logger.info("redaction", { context });
		return spies.info.mock.calls[0][0] as string;
	};

	it("should handle circular references gracefully", () => {
		const obj: Record<string, unknown> = { name: "parent" };
		obj.self = obj;
		expect(written(obj)).toContain("[Circular]");
	});

	it("should keep nested Date toJSON and mask nested PEM", () => {
		const pem = "-----BEGIN KEY-----\nxxxx\n-----END KEY-----";
		const line = written({ at: new Date(0), list: [pem] });
		expect(line).toContain("1970-01-01T00:00:00.000Z");
		expect(line).toContain("[REDACTED PEM]");
		expect(line).not.toContain("xxxx");
	});

	it.each([
		[
			"password, token, secret, authorization",
			{
				password: "supersecret",
				token: "abc123",
				secret: "my-secret",
				authorization: "Bearer xyz",
			},
		],
		[
			"TLS and certificate",
			{
				tlsKey: "server-key-content",
				tlsCert: "server-cert-content",
				tlsCa: "ca-cert-content",
				certificatePath: "/certs/client.crt",
				keyCertificatePath: "/certs/client.key",
				rootCACertPath: "/certs/ca.crt",
				apiSecret: "my-api-token",
				db_password: "db-pass-123",
			},
		],
	])("should redact %s keys", (_name, sensitive) => {
		const line = written({ ...sensitive, normalKey: "visible" });
		expect(line).toContain('"[REDACTED]"');
		expect(line).toContain("visible");
		for (const value of Object.values(sensitive)) {
			expect(line).not.toContain(value);
		}
	});
});

describe("logger singleton", () => {
	const OLD_ENV = { ...process.env };
	afterEach(() => {
		process.env = { ...OLD_ENV };
	});

	function load(nodeEnv?: string, logLevel?: string) {
		delete process.env.NODE_ENV;
		delete process.env.LOG_LEVEL;
		Object.assign(
			process.env,
			nodeEnv && { NODE_ENV: nodeEnv },
			logLevel && { LOG_LEVEL: logLevel }
		);
		let loaded: any;
		jest.isolateModules(() => {
			loaded = require("@trading-model/runtime-http/logger");
		});
		return loaded;
	}

	it.each([
		["development", undefined, "Debug"],
		["staging", undefined, "Info"],
		["production", undefined, "Warn"],
		[undefined, undefined, "Debug"],
		// LOG_LEVEL is accepted in any case
		["production", "DEBUG", "Debug"],
	])("NODE_ENV %s, LOG_LEVEL %s gives %s", (nodeEnv, logLevel, expected) => {
		const loaded = load(nodeEnv, logLevel);
		expect(loaded.logger._logLevel).toBe(loaded.LogLevel[expected]);
	});

	it("should write INFO in production when LOG_LEVEL is info", () => {
		load("production", "info").logger.info("Service started successfully");
		expect(spies.info).toHaveBeenCalledTimes(1);
		expect(String(spies.info.mock.calls[0][0])).toContain(
			"Service started successfully"
		);
	});

	it("should hide WARN when LOG_LEVEL is error", () => {
		load("development", "error").logger.warn("hidden");
		expect(spies.warn).not.toHaveBeenCalled();
	});

	it("should fall back to the NODE_ENV default and warn on an invalid LOG_LEVEL", () => {
		const { logger, LogLevel } = load("production", "verbose");
		expect(logger._logLevel).toBe(LogLevel.Warn);
		expect(spies.warn).toHaveBeenCalledTimes(1);
		expect(String(spies.warn.mock.calls[0][0])).toContain("Invalid LOG_LEVEL");
		expect(String(spies.warn.mock.calls[0][0])).toContain("verbose");
	});
});
