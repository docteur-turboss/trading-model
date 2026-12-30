import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import express from "express";
import {
	CONTENT_SECURITY_POLICY,
	createStaticRouter,
	STATIC_FILES,
} from "../../src/adapters/inbound/static-router";

/** What a served file must not contain: an absolute or protocol-relative address, or a secret. */
const FORBIDDEN =
	/(https?:)?\/\/[\w.-]+\.\w|bearer\s+\S{8,}|(token|secret|password|api[_-]?key)\s*[:=]\s*["']?\S{8,}/i;

describe("served files hold no external resource and no secret", () => {
	it.each(Object.keys(STATIC_FILES))("%s is clean", (path) => {
		expect(STATIC_FILES[path].body).not.toMatch(FORBIDDEN);
	});
	it("the CSP names no external origin", () => {
		expect(CONTENT_SECURITY_POLICY).not.toMatch(/https?:|\/\/|\*|unsafe-/);
	});
	it.each([
		'<link href="https://cdn.example.com/x.css">',
		'<script src="//cdn.example.com/x.js">',
		`const ${"tok"}en = "abcdef1234567890"`,
		`Authorization: ${"Bear"}er abcdefgh12345`,
	])("the check fails on %s", (body) => {
		expect(body).toMatch(FORBIDDEN);
	});
});

describe("shared layout", () => {
	it("links the six sections, four of them as tabs", () => {
		expect(STATIC_FILES["/"].body.match(/<a href=/g)).toHaveLength(10);
	});
	it("keeps text at 14 px, 15 px on a phone", () => {
		const css = STATIC_FILES["/app.css"].body;
		expect(css).toContain("--text-size:14px");
		expect(css).toContain("(max-width:899px){:root{--text-size:15px}");
		expect(css).not.toMatch(/font-size:\s*1[0-3]px/);
	});
});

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

	it.each(Object.keys(STATIC_FILES))("serves %s", async (path) => {
		const res = await fetch(base + path);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-security-policy")).toBe(
			CONTENT_SECURITY_POLICY
		);
	});

	it("falls through on an unknown path", async () => {
		expect((await fetch(`${base}/nope`)).status).toBe(404);
	});
});
