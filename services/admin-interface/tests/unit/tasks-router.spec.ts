import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import express from "express";
import { createTasksRouter } from "../../src/adapters/inbound/tasks-router";
import { AnswerError } from "../../src/adapters/outbound/github-answer";

let tasksDown = false;
const server = express()
	.use(express.json())
	.use(
		createTasksRouter(
			{
				get: async () => {
					if (tasksDown) {
						throw new Error("gh");
					}
					return { decisions: [] };
				},
			} as never,
			{
				post: async (n: number, id: string) => {
					if (id === "closed") {
						throw new AnswerError(409, "closed");
					}
					if (id === "boom") {
						throw new Error("gh");
					}
					return `https://github.com/o/r/issues/${n}#c`;
				},
			} as never
		)
	)
	.listen(0);
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const send = (path: string, body?: unknown) =>
	fetch(`${base()}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

beforeAll(() => new Promise<void>((r) => server.once("listening", r)));
afterAll(() => new Promise((r) => server.close(r)));

describe("tasks router", () => {
	it("lists, and answers 502 when GitHub is down", async () => {
		expect((await send("/api/tasks")).status).toBe(200);
		tasksDown = true;
		expect((await send("/api/tasks")).status).toBe(502);
	});

	it.each([
		["ok", "/api/tasks/7/answer", { id: "a", text: "oui" }, 201],
		["bad number", "/api/tasks/x/answer", { id: "a", text: "oui" }, 400],
		["no id", "/api/tasks/7/answer", { text: "oui" }, 400],
		["blank text", "/api/tasks/7/answer", { id: "a", text: " " }, 400],
		[
			"AnswerError status",
			"/api/tasks/7/answer",
			{ id: "closed", text: "x" },
			409,
		],
		["other error", "/api/tasks/7/answer", { id: "boom", text: "x" }, 502],
	])("answer: %s", async (_n, path, body, status) => {
		expect((await send(path, body)).status).toBe(status);
	});
});
