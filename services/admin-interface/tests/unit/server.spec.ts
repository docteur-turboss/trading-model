import { copyFileSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import express from "express";

let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base: string;

beforeAll(async () => {
	process.env.SERVICE_NAME = "admin-interface";
	process.env.INSTANCE_ID = "admin-interface-1";
	for (const key of ["TLS_KEY_PATH", "TLS_CERT_PATH", "TLS_CA_PATH"]) {
		process.env[key] = "/unused";
	}
	// The service reads alert-texts.yml from its working directory (the image's /app).
	const cwd = mkdtempSync(join(tmpdir(), "admin-"));
	copyFileSync(
		join(__dirname, "../../../../deploy/k8s/infra/config/alert-texts.yml"),
		join(cwd, "alert-texts.yml")
	);
	jest.spyOn(process, "cwd").mockReturnValue(cwd);
	const { mountRoutes } =
		require("../../src/application/server") as typeof import("../../src/application/server");
	const app = express();
	// configureApp mounts the probes this way, before the routes.
	app.get("/ping", (_req, res) => res.send("pong"));
	mountRoutes(app);
	server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.close();
});

describe("mounted routes, no Cloudflare configuration", () => {
	it.each(["/", "/api/tasks", "/api/alerts", "/app.js"])(
		"%s answers 403",
		async (path) => {
			expect((await fetch(base + path)).status).toBe(403);
		}
	);
	it.each(["/ping", "/metrics"])("%s still answers 200", async (path) => {
		const res = await fetch(base + path);
		expect(res.status).toBe(200);
		expect(await res.text()).not.toContain("<html");
	});
});
