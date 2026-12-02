import { describe, expect, it, jest } from "@jest/globals";
import { MTLSAuthorizationMiddleware } from "../../../../src/mtls-authorization";
import { mtlsDenialsTotal } from "../../../../src/outbound-metrics";
import { ServiceId } from "@trading-model/primitives/primitives";
import type { NextFunction, Request, Response } from "express";

const spiffe = (name: string) =>
	`spiffe://trading-model.local/ns/trading-model/sa/${name}`;

/** Runs the middleware of `target`; resolves the argument `next` got (undefined: allowed). */
async function run(
	target: string,
	clientIdentity: string | undefined,
	method = "GET",
	path = "/training-status"
): Promise<unknown> {
	const next = jest.fn<(...args: any[]) => any>();
	const req = { clientIdentity, method, path } as unknown as Request;
	await MTLSAuthorizationMiddleware(ServiceId.of(target))(
		req,
		{} as Response,
		next as NextFunction
	);
	expect(next).toHaveBeenCalledTimes(1);
	return next.mock.calls[0][0];
}

const denials = async (reason: string) =>
	(await mtlsDenialsTotal.get()).values.find((v) => v.labels.reason === reason)
		?.value ?? 0;

describe("MTLSAuthorizationMiddleware", () => {
	it("lets a caller listed in DEFAULT_ACL through", async () => {
		expect(
			await run("trader-trainer", spiffe("model-evaluator"))
		).toBeUndefined();
	});

	it("denies a caller missing from the ACL, 403, counted", async () => {
		const before = await denials("caller_not_allowed");
		expect(await run("api-gateway", spiffe("trader-trainer"))).toMatchObject({
			status: 403,
		});
		expect(await denials("caller_not_allowed")).toBe(before + 1);
	});

	it("denies a target without policy, 403", async () => {
		const before = await denials("no_policy");
		expect(await run("unknown-service", spiffe("api-gateway"))).toMatchObject(
			{ status: 403 }
		);
		expect(await denials("no_policy")).toBe(before + 1);
	});

	it("answers 401 without client identity", async () => {
		expect(await run("trader-trainer", undefined)).toMatchObject({
			status: 401,
		});
	});

	it("denies an identity that is not a SPIFFE id, 403", async () => {
		expect(await run("trader-trainer", "client:gateway")).toMatchObject({
			status: 403,
		});
	});

	describe("metrics scrape", () => {
		it("lets prometheus read GET /metrics on any service", async () => {
			expect(
				await run("trader-trainer", spiffe("prometheus"), "GET", "/metrics")
			).toBeUndefined();
		});

		it("still denies prometheus every other route", async () => {
			expect(await run("trader-trainer", spiffe("prometheus"))).toBeDefined();
		});

		it("lets a service read its own GET /metrics (canary gate)", async () => {
			expect(
				await run("trader-trainer", spiffe("trader-trainer"), "GET", "/metrics")
			).toBeUndefined();
		});

		it("denies a service the routes of itself it is not allowed", async () => {
			expect(
				await run("trader-trainer", spiffe("trader-trainer"))
			).toBeDefined();
		});

		it("denies another service the metrics", async () => {
			expect(
				await run(
					"trader-trainer",
					spiffe("financial-scraper"),
					"GET",
					"/metrics"
				)
			).toBeDefined();
		});

		it("denies a POST on /metrics", async () => {
			expect(
				await run("trader-trainer", spiffe("prometheus"), "POST", "/metrics")
			).toBeDefined();
		});
	});
});
