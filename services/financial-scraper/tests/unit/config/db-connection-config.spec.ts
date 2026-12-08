import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { createDbConfigFromEnv } from "../../../src/config/db-connection-config";

describe("createDbConfigFromEnv", () => {
	const OLD_ENV = process.env;

	beforeEach(() => {
		process.env = Object.fromEntries(
			Object.entries(OLD_ENV).filter(([name]) => !name.startsWith("DB_"))
		);
	});

	afterEach(() => {
		process.env = OLD_ENV;
	});

	it("should default to a local dev database, without password or TLS", () => {
		const config = createDbConfigFromEnv();
		expect(config).toEqual({
			host: "127.0.0.1",
			port: 3306,
			user: "root",
			password: "",
			database: "financial_scraper",
		});
	});

	it.each([
		[undefined, "pass"],
		["root", "pass"],
		["scraper", undefined],
		["scraper", ""],
	])("should refuse user %s / password %s in production", (user, password) => {
		process.env.NODE_ENV = "production";
		process.env.DB_USER = user;
		process.env.DB_PASSWORD = password;
		expect(() => createDbConfigFromEnv()).toThrow(/production/);
	});

	it("should accept a dedicated user in production", () => {
		process.env.NODE_ENV = "production";
		process.env.DB_USER = "scraper";
		process.env.DB_PASSWORD = "pass";
		expect(createDbConfigFromEnv().user).toBe("scraper");
	});

	it("should read from environment variables, overrides winning", () => {
		Object.assign(process.env, {
			DB_HOST: "192.168.1.1",
			DB_PORT: "5432",
			DB_USER: "admin",
			DB_PASSWORD: "secret",
			DB_NAME: "test_db",
		});

		expect(createDbConfigFromEnv()).toEqual({
			host: "192.168.1.1",
			port: 5432,
			user: "admin",
			password: "secret",
			database: "test_db",
		});
		expect(createDbConfigFromEnv({ host: "10.0.0.1" as never }).host).toBe(
			"10.0.0.1"
		);
	});

	it("should load the CA of DB_SSL_CA", () => {
		const dir = mkdtempSync(join(tmpdir(), "db-ca-"));
		const path = join(dir, "ca.crt");
		writeFileSync(path, "PEM");
		process.env.DB_SSL_CA = path;
		expect(createDbConfigFromEnv().ssl).toEqual({ ca: "PEM" });
		rmSync(dir, { recursive: true });
	});

	it("should load the client certificate of DB_SSL_CERT / DB_SSL_KEY", () => {
		const dir = mkdtempSync(join(tmpdir(), "db-cert-"));
		for (const [name, body] of [
			["ca.crt", "CA"],
			["tls.crt", "CERT"],
			["tls.key", "KEY"],
		]) {
			writeFileSync(join(dir, name), body);
		}
		process.env.DB_SSL_CA = join(dir, "ca.crt");
		process.env.DB_SSL_CERT = join(dir, "tls.crt");
		process.env.DB_SSL_KEY = join(dir, "tls.key");
		expect(createDbConfigFromEnv().ssl).toEqual({
			ca: "CA",
			cert: "CERT",
			key: "KEY",
		});
		rmSync(dir, { recursive: true });
	});

	it("should throw when only one of DB_SSL_CERT / DB_SSL_KEY is set", () => {
		process.env.DB_SSL_CERT = "/x/tls.crt";
		expect(() => createDbConfigFromEnv()).toThrow(/together/);
	});

	it("should throw when the CA file is unreadable", () => {
		process.env.DB_SSL_CA = "/nonexistent/ca.crt";
		expect(() => createDbConfigFromEnv()).toThrow(/ENOENT/);
	});
});
