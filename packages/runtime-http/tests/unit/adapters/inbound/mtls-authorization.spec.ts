import { describe, expect, it, jest } from "@jest/globals";
import { ServiceId } from "@trading-model/primitives/primitives";
import type { NextFunction, Request, Response } from "express";
import { MTLSAuthorizationMiddleware } from "../../../../src/mtls-authorization";
import { mtlsDenialsTotal } from "../../../../src/mtls-metrics";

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

const TRAINER = "trader-trainer";
const STATUS = "/training-status";

describe("MTLSAuthorizationMiddleware", () => {
	it.each([
		["a caller listed in DEFAULT_ACL", "api-gateway", STATUS],
		["prometheus on GET /metrics", "prometheus", "/metrics"],
		["a service on its own GET /metrics (release check)", TRAINER, "/metrics"],
	])("lets through %s", async (_case, caller, path) => {
		expect(await run(TRAINER, spiffe(caller), "GET", path)).toBeUndefined();
	});

	it.each([
		["prometheus on another route", "prometheus", "GET", STATUS],
		["a service on its own other routes", TRAINER, "GET", STATUS],
		["another service on /metrics", "financial-scraper", "GET", "/metrics"],
		["a POST on /metrics", "prometheus", "POST", "/metrics"],
	])("denies %s", async (_case, caller, method, path) => {
		expect(await run(TRAINER, spiffe(caller), method, path)).toBeDefined();
	});

	it("lets the readers of the scraper's history in, not the edge proxy", async () => {
		const scraper = "financial-scraper";
		for (const reader of [TRAINER, "decision-consumer"]) {
			expect(await run(scraper, spiffe(reader))).toBeUndefined();
		}
		expect(await run(scraper, spiffe("edge-proxy"))).toMatchObject({
			status: 403,
		});
	});

	it.each([
		["a caller missing from the ACL", "api-gateway", "caller_not_allowed"],
		["a target without policy", "unknown-service", "no_policy"],
	])("denies %s, 403, counted", async (_case, target, reason) => {
		const before = await denials(reason);
		expect(await run(target, spiffe(TRAINER))).toMatchObject({ status: 403 });
		expect(await denials(reason)).toBe(before + 1);
	});

	it.each([
		["without client identity", undefined, 401],
		["of an identity that is not a SPIFFE id", "client:gateway", 403],
	])("rejects a request %s", async (_case, identity, status) => {
		expect(await run(TRAINER, identity)).toMatchObject({ status });
	});
});
