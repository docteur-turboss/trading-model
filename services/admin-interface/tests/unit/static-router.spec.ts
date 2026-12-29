import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import express from "express";
import { createStaticRouter } from "../../src/adapters/inbound/static-router";

describe("static router", () => {
	let base: string;
	let server: ReturnType<ReturnType<typeof express>["listen"]>;

	beforeAll(async () => {
		server = express().use(createStaticRouter()).listen(0);
		await new Promise((resolve) => server.once("listening", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(() => {
		server.close();
	});

	it.each(["/", "/app.css"])("serves %s", async (path) => {
		expect((await fetch(base + path)).status).toBe(200);
	});

	it("falls through on an unknown path", async () => {
		expect((await fetch(`${base}/nope`)).status).toBe(404);
	});
});
