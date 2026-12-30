import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { configureApp } from "@trading-model/runtime-http/configure-app";

let server: ReturnType<ReturnType<typeof configureApp>["listen"]>;
let base: string;

beforeAll(async () => {
	for (const key of ["TLS_KEY_PATH", "TLS_CERT_PATH", "TLS_CA_PATH"]) {
		process.env[key] = "/unused";
	}
	const { mountRoutes } = require("../../src/application/server") as typeof import("../../src/application/server");
	const app = configureApp();
	mountRoutes(app);
	server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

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
