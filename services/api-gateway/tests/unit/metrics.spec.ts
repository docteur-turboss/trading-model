import { describe, expect, it, jest } from "@jest/globals";
import type { Request, Response } from "express";
import { metricsHandler } from "../../src/infrastructure/config/metrics";

describe("metrics", () => {
	it("metricsHandler sets the content type and sends the metrics", async () => {
		const res = { set: jest.fn(), send: jest.fn() };

		await metricsHandler({} as Request, res as unknown as Response, jest.fn());
		await new Promise((resolve) => setImmediate(resolve));

		expect(res.set).toHaveBeenCalledWith(
			"Content-Type",
			expect.stringContaining("text/plain")
		);
		expect(res.send).toHaveBeenCalledWith(
			expect.stringContaining("gw_auth_failures_total")
		);
	});
});
