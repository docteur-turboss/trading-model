import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurationMs } from "@trading-model/primitives/primitives";
import express from "express";
import { logger } from "../../../src/logger";
import {
	createReadinessHandler,
	type ReadinessCheck,
	svidReadinessCheck,
} from "../../../src/readiness";
import { get } from "./support/get";

function ready(checks: ReadinessCheck[]) {
	const app = express();
	app.get("/health/ready", createReadinessHandler(checks));
	return get(app, "/health/ready");
}

const passing = { name: "db", check: () => true };

describe("createReadinessHandler", () => {
	afterEach(() => jest.restoreAllMocks());

	it.each([
		["sync", () => true],
		["async", async () => true],
	])("should return 200 when all %s checks pass", async (_kind, check) => {
		const warn = jest.spyOn(logger, "warn");

		const { status, body } = await ready([passing, { name: "redis", check }]);

		expect(status).toBe(200);
		expect(JSON.parse(body).status).toBe("ok");
		expect(warn).not.toHaveBeenCalled();
	});

	it.each([
		["returns false", () => false],
		[
			"throws",
			() => {
				throw new Error("boom");
			},
		],
	])("should return 503 and log when a check %s", async (_kind, check) => {
		const warn = jest.spyOn(logger, "warn");

		const { status } = await ready([passing, { name: "redis", check }]);

		expect(status).toBe(503);
		expect(warn).toHaveBeenCalledWith("Readiness check failed", {
			checks: { db: "ok", redis: "error" },
		});
	});

	it("should report a check that never answers as error within the bound", async () => {
		const hung = {
			name: "hung",
			check: () => new Promise<boolean>(() => {}),
			timeoutMs: DurationMs.of(50),
		};
		const started = Date.now();
		const { status, body } = await ready([hung, passing]);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(status).toBe(503);
		expect(JSON.parse(body).checks).toEqual({ hung: "error", db: "ok" });
	});

	const svidEnv = (file: string) => ({
		TLS_KEY_PATH: file,
		TLS_CERT_PATH: file,
		TLS_CA_PATH: file,
	});

	it("svid check passes on readable files and rejects a missing one", async () => {
		const warn = jest.spyOn(logger, "warn");
		// Readable but not a certificate: ready, and logged.
		const env = svidEnv(__filename);
		await expect(svidReadinessCheck(env).check()).resolves.toBe(true);
		expect(warn).toHaveBeenCalledWith(
			"SVID certificate unreadable or unparsable",
			{ error: expect.any(String) }
		);
		await expect(
			svidReadinessCheck({ ...env, TLS_CA_PATH: "/missing/ca.pem" }).check()
		).rejects.toThrow();
	});

	it("svid check is not ready once the certificate has expired", async () => {
		const dir = mkdtempSync(join(tmpdir(), "svid-"));
		const cert = join(dir, "svid.pem");
		writeFileSync(
			cert,
			// Self-signed, notAfter 2020-01-02.
			`-----BEGIN CERTIFICATE-----
MIIBbjCCAROgAwIBAgIUc6J7FD5/7WMOMsxmKRm0pUOmfJAwCgYIKoZIzj0EAwIw
DDEKMAgGA1UEAwwBdDAeFw0yMDAxMDEwMDAwMDBaFw0yMDAxMDIwMDAwMDBaMAwx
CjAIBgNVBAMMAXQwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQbMNfVwSXOZx5d
rDfPPbg8n/VfyBRxtCGbidW+pQQFea6gissszctWwc0PccPSgY8wcdVq5uyE7biv
ReSf4DYao1MwUTAdBgNVHQ4EFgQUugKln4D5/5wMX4OzeuBBWfkLeKswHwYDVR0j
BBgwFoAUugKln4D5/5wMX4OzeuBBWfkLeKswDwYDVR0TAQH/BAUwAwEB/zAKBggq
hkjOPQQDAgNJADBGAiEAh+eLcCHf/mkpGsqetbSA4pGyugkzhD6yBm/O1OcD04sC
IQC2HhfiumYFB3cRq0RG73ODF2a+Uk3iR2tFt9BoanMLfQ==
-----END CERTIFICATE-----
`
		);
		try {
			await expect(svidReadinessCheck(svidEnv(cert)).check()).resolves.toBe(
				false
			);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});
});
