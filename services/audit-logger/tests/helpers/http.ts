import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll } from "@jest/globals";
import express from "express";
import { eventsRoutes } from "../../src/adapters/inbound/http/events.routes";
import { fn } from "./mock";

/** Serves the events routes over a mock repository for the current suite. */
export function serveEvents() {
	const repo = { query: fn(), findById: fn(), getStats: fn() };
	let server: Server;
	beforeAll(async () => {
		const app = express();
		app.use(eventsRoutes(repo as never));
		await new Promise<void>((resolve) => {
			server = app.listen(0, () => resolve());
		});
	});
	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});
	const request = (path: string) =>
		fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1${path}`
		);
	return { repo, request };
}
