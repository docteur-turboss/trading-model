import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import type { HttpStatusCode } from "@trading-model/contracts/http-status";
import {
	defineRoute,
	ErrorResponse,
	parseRequest,
	responseIssues,
} from "@trading-model/runtime-http/api-route/api-route";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import express, {
	type NextFunction,
	type Request,
	type Response,
} from "express";
import { z } from "zod";

const listEntries = defineRoute({
	method: "GET",
	path: "/entries/:topic",
	summary: "List the entries of a topic",
	params: z.object({ topic: z.string().min(1) }),
	query: z.object({
		limit: z.coerce.number().int().min(1).max(100).default(10),
	}),
	responses: {
		200: z.object({
			topic: z.string(),
			limit: z.number().int(),
			at: z.iso.datetime(),
		}),
		400: ErrorResponse,
	},
});

const download = defineRoute({
	method: "GET",
	path: "/v2/files/:name",
	summary: "Download a file",
	responses: { 200: null, 404: ErrorResponse },
});

const addEntry = defineRoute({
	method: "POST",
	path: "/entries",
	summary: "Add an entry",
	body: z.object({ name: z.string() }),
	responses: { 201: null, 400: ErrorResponse },
});

const AT = "2026-10-28T00:00:00Z";
const entry = { topic: "t", limit: 5, at: AT };

describe("parseRequest", () => {
	it("returns the parsed values, defaults and coercions applied", () => {
		const request = { params: { topic: "t" }, query: { limit: "5" } };

		expect(parseRequest(listEntries, request)).toEqual({
			success: true,
			input: { params: { topic: "t" }, query: { limit: 5 }, body: undefined },
		});
	});

	it("reports every failing field, prefixed with its part", () => {
		const parsed = parseRequest(listEntries, {
			params: { topic: "" },
			query: { limit: "500" },
		});

		expect(parsed.success).toBe(false);
		expect(!parsed.success && parsed.error).toEqual({
			error: "Validation failed",
			details: [
				{ field: "params.topic", message: expect.any(String) },
				{ field: "query.limit", message: expect.any(String) },
			],
		});
		expect(
			ErrorResponse.safeParse(!parsed.success && parsed.error).success
		).toBe(true);
	});

	it("validates a missing part as empty", () => {
		expect(parseRequest(addEntry, {}).success).toBe(false);
	});
});

describe("responseIssues", () => {
	const prefix = "GET /entries/:topic →";

	it.each([
		["after the JSON round trip", { ...entry, at: new Date(AT) }],
		["already serialized", JSON.stringify(entry)],
	])("accepts a body that matches %s", (_case, data) => {
		expect(responseIssues(listEntries, 200, data)).toEqual([]);
	});

	it("names the field that does not match", () => {
		expect(
			responseIssues(listEntries, 200, { topic: "t", limit: "5", at: "x" })
		).toEqual([
			expect.stringMatching(/^GET \/entries\/:topic → 200: limit: /),
			expect.stringMatching(/^GET \/entries\/:topic → 200: at: /),
		]);
	});

	it("names the fields the schema does not declare, nested ones included", () => {
		expect(responseIssues(listEntries, 200, { ...entry, _id: "a" })).toEqual([
			`${prefix} 200: _id: not in the response schema`,
		]);
		const nested = defineRoute({
			method: "GET",
			path: "/n",
			summary: "s",
			responses: { 200: z.array(z.object({ a: z.object({ b: z.number() }) })) },
		});
		expect(responseIssues(nested, 200, [{ a: { b: 1, c: 2 } }])).toEqual([
			"GET /n → 200: 0.a.c: not in the response schema",
		]);
	});

	it("rejects an undeclared status", () => {
		expect(responseIssues(listEntries, 404, {})).toEqual([
			`${prefix} 404: status not declared in the route's responses`,
		]);
	});

	it("checks a response declared without body", () => {
		expect(responseIssues(addEntry, 201, undefined)).toEqual([]);
		expect(responseIssues(addEntry, 201, { id: 1 })).toEqual([
			"POST /entries → 201: declared without body, got one",
		]);
	});
});

describe("mountRoute", () => {
	let baseUrl: string;
	let server: ReturnType<ReturnType<typeof express>["listen"]>;

	const call = (path: string, init?: RequestInit) =>
		fetch(`${baseUrl}${path}`, init);
	const post = (name: string) =>
		call("/entries", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name }),
		});

	beforeAll(async () => {
		const router = express.Router();
		mountRoute(router, listEntries, ({ params, query }) =>
			sendResponse(
				{ topic: params.topic, limit: query.limit, at: new Date(0) },
				200 as HttpStatusCode
			)
		);
		mountRoute(router, download, () => ({
			status: 200 as HttpStatusCode,
			data: Buffer.from([0, 1, 255]),
			contentType: "application/octet-stream",
			headers: { "x-checksum": "abc" },
		}));
		mountRoute(router, addEntry, ({ body }) => {
			if (body.name === "boom") {
				throw new Error("handler failure");
			}
			return sendResponse(undefined, 201 as HttpStatusCode);
		});
		const app = express();
		app.use(express.json());
		app.use(router);
		app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
			res.status(500).json({ error: err.message });
		});
		await new Promise<void>((resolve) => {
			server = app.listen(0, () => resolve());
		});
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	it("serves the parsed input to the handler", async () => {
		const res = await call("/entries/market?limit=3");

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({
			topic: "market",
			limit: 3,
			at: "1970-01-01T00:00:00.000Z",
		});
		expect(responseIssues(listEntries, res.status, body)).toEqual([]);
	});

	it("answers 400 with an ErrorResponse before calling the handler", async () => {
		const res = await call("/entries/market?limit=0");

		expect(res.status).toBe(400);
		expect(responseIssues(listEntries, res.status, await res.json())).toEqual(
			[]
		);
	});

	it("mounts the entry's method", async () => {
		expect((await post("a")).status).toBe(201);
		expect((await call("/entries")).status).toBe(404);
	});

	it("sends a binary body with its media type and headers, only at its /v<major> path", async () => {
		const res = await call("/v2/files/a.bin");

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("x-checksum")).toBe("abc");
		expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0, 1, 255]);
		expect((await call("/files/a.bin")).status).toBe(404);
	});

	it("passes a handler error to the Express error handler", async () => {
		const res = await post("boom");

		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "handler failure" });
	});
});
