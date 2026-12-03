import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

let mockMtime = 1;
jest.mock("node:fs", () => ({
	statSync: jest.fn((..._args: any[]) => ({
		mtimeMs: mockMtime,
		ino: 1,
		size: 1,
	})),
	readFileSync: jest.fn((path: string) => {
		if (path.includes("ca")) {
			return "-----BEGIN CERTIFICATE-----\nmock-ca";
		}
		if (path.includes("cert")) {
			return "-----BEGIN CERTIFICATE-----\nmock-cert";
		}
		if (path.includes("key")) {
			return "-----BEGIN RSA PRIVATE KEY-----\nmock-key";
		}
		return "-----BEGIN CERTIFICATE-----\ndefault";
	}),
}));

import fs from "node:fs";
import type { FilePath } from "@trading-model/primitives/primitives/file-path";
import {
	buildHttpsAgentOptions,
	loadTlsPemBundleSync,
	TLS_RELOAD_CHECK_INTERVAL_MS,
} from "@trading-model/runtime-http/http-tls-loader";

const caPath = "/etc/tls/ca.pem" as unknown as FilePath;
const certPath = "/etc/tls/cert.pem" as unknown as FilePath;
const keyPath = "/etc/tls/key.pem" as unknown as FilePath;
const emptyPath = "" as unknown as FilePath;

describe("loadTlsPemBundleSync", () => {
	it("should return empty object when no config", () => {
		expect(loadTlsPemBundleSync()).toEqual({});
	});

	it("should load CA certificate only", () => {
		const result = loadTlsPemBundleSync({
			caPath,
			certPath: emptyPath,
			keyPath: emptyPath,
		});
		expect(result.caPem).toBeDefined();
		expect(result.certPem).toBeUndefined();
		expect(result.keyPem).toBeUndefined();
	});

	it("should load client certificate only", () => {
		const result = loadTlsPemBundleSync({
			caPath: emptyPath,
			certPath,
			keyPath: emptyPath,
		});
		expect(result.caPem).toBeUndefined();
		expect(result.certPem).toBeDefined();
		expect(result.keyPem).toBeUndefined();
	});

	it("should load client key only", () => {
		const result = loadTlsPemBundleSync({
			caPath: emptyPath,
			certPath: emptyPath,
			keyPath,
		});
		expect(result.caPem).toBeUndefined();
		expect(result.certPem).toBeUndefined();
		expect(result.keyPem).toBeDefined();
	});

	it("should load all TLS files", () => {
		const result = loadTlsPemBundleSync({ caPath, certPath, keyPath });
		expect(result.caPem).toContain("-----BEGIN CERTIFICATE-----");
		expect(result.certPem).toContain("-----BEGIN CERTIFICATE-----");
		expect(result.keyPem).toContain("-----BEGIN RSA PRIVATE KEY-----");
	});
});

describe("buildHttpsAgentOptions", () => {
	it("should return undefined when config is empty", () => {
		expect(buildHttpsAgentOptions()).toBeUndefined();
	});

	it("should build agent options with all fields", () => {
		const opts = buildHttpsAgentOptions({ caPath, certPath, keyPath });
		expect(opts).toBeDefined();
		expect(opts!.ca).toContain("-----BEGIN CERTIFICATE-----");
		expect(opts!.cert).toContain("-----BEGIN CERTIFICATE-----");
		expect(opts!.key).toContain("-----BEGIN RSA PRIVATE KEY-----");
	});

	it.each([
		["financial-scraper", "trader-trainer", "ERR_TLS_CERT_ALTNAME_INVALID"],
		["trader-trainer", "trader-trainer", undefined],
	])("server SVID %s, expected %s -> %s", (actual, expected, code) => {
		const check = buildHttpsAgentOptions(
			{ caPath, certPath, keyPath },
			expected
		)!.checkServerIdentity!;
		const cert = {
			subjectaltname: `URI:spiffe://trading-model.local/ns/trading-model/sa/${actual}`,
		} as never;
		expect(
			(check("10.0.0.7", cert) as { code?: string } | undefined)?.code
		).toBe(code);
	});
});

describe("loadTlsPemBundleSync cache", () => {
	const paths = {
		caPath: "/rot/ca.pem" as unknown as FilePath,
		certPath: "/rot/cert.pem" as unknown as FilePath,
		keyPath: "/rot/key.pem" as unknown as FilePath,
	};
	const read = fs.readFileSync as unknown as jest.Mock<(...args: any[]) => any>;
	let now = 1_000_000;
	beforeEach(() => {
		jest.spyOn(Date, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("reads once, rereads all three after mtime change past the interval, keeps old bundle on failure", () => {
		read.mockClear();
		const first = loadTlsPemBundleSync(paths);
		loadTlsPemBundleSync(paths);
		expect(read).toHaveBeenCalledTimes(3);

		mockMtime = 2;
		now += 1000;
		expect(loadTlsPemBundleSync(paths)).toBe(first); // inside interval
		expect(read).toHaveBeenCalledTimes(3);

		now += TLS_RELOAD_CHECK_INTERVAL_MS;
		const second = loadTlsPemBundleSync(paths);
		expect(second).not.toBe(first);
		expect(read).toHaveBeenCalledTimes(6);

		mockMtime = 3;
		now += TLS_RELOAD_CHECK_INTERVAL_MS;
		read.mockImplementationOnce(() => {
			throw new Error("boom");
		});
		jest.spyOn(process, "emitWarning").mockImplementation(() => undefined);
		expect(loadTlsPemBundleSync(paths)).toBe(second);
	});
});
