import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, jest } from "@jest/globals";
import { logger } from "@trading-model/runtime-http/logger";
import express from "express";
import {
	type AdminActionRecorded,
	createAuditActions,
} from "../../src/adapters/inbound/audit-actions";

const servers: { close: () => void }[] = [];
afterAll(() => {
	for (const s of servers) {
		s.close();
	}
});

async function call(
	publish: (event: AdminActionRecorded) => Promise<void>,
	method: string
) {
	const app = express();
	app.use(createAuditActions(publish, "owner@example.com"));
	app.all("/api/kill-switch", (_req, res) => {
		res.status(202).json({ engaged: true });
	});
	const server = app.listen(0, "127.0.0.1");
	servers.push(server);
	await new Promise((resolve) => server.once("listening", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/kill-switch`;
	const res = await fetch(url, { method });
	await new Promise((resolve) => setTimeout(resolve, 20));
	return res;
}

describe("createAuditActions", () => {
	it("records a POST with its action, identity and result", async () => {
		const publish = jest.fn<(e: AdminActionRecorded) => Promise<void>>(
			async () => undefined
		);
		await call(publish, "POST");
		expect(publish).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "POST /api/kill-switch",
				actor: "owner@example.com",
				result: "success",
				status: 202,
			})
		);
	});

	it("does not record a read", async () => {
		const publish = jest.fn<(e: AdminActionRecorded) => Promise<void>>();
		await call(publish, "GET");
		expect(publish).not.toHaveBeenCalled();
	});

	it("lets the action through and logs an error when Redis is down", async () => {
		const error = jest.spyOn(logger, "error").mockImplementation(() => logger);
		const publish = jest.fn<(e: AdminActionRecorded) => Promise<void>>(
			async () => {
				throw new Error("ECONNREFUSED redis");
			}
		);
		const res = await call(publish, "POST");
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ engaged: true });
		expect(error).toHaveBeenCalledWith(
			"admin action not recorded in the audit trail",
			expect.objectContaining({ error: "ECONNREFUSED redis" })
		);
	});
});
