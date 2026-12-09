import { describe, expect, it, jest } from "@jest/globals";
import { HTTP_HEADERS } from "@trading-model/contracts/http-headers";
import { CorrelationId } from "@trading-model/primitives/primitives";
import {
	correlationIdMiddleware,
	getBusCorrelationId,
	getCorrelationId,
	runWithCorrelationId,
} from "@trading-model/runtime-http/correlation-id";
import type { NextFunction, Request, Response } from "express";

const { CORRELATION_ID, X_REQUEST_ID } = HTTP_HEADERS;

/** Runs the middleware on `headers`; `onNext` runs inside the request context. */
function run(headers: Record<string, string>, onNext = () => {}) {
	const req = { headers } as unknown as Request;
	const setHeader = jest.fn<(...args: any[]) => any>();
	const next = jest.fn<(...args: any[]) => any>(onNext);
	correlationIdMiddleware(
		req,
		{ setHeader } as unknown as Response,
		next as NextFunction
	);
	return { id: req.correlationId, setHeader, next };
}

describe("correlationIdMiddleware", () => {
	it.each([
		["too long", "a".repeat(65)],
		["with forbidden characters", 'bad id"\n{x}'],
		["absent", ""],
	])("should generate a UUID for an incoming id %s", (_label, bad) => {
		const { id, setHeader, next } = run(bad ? { [CORRELATION_ID]: bad } : {});

		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		expect(setHeader).toHaveBeenCalledWith(CORRELATION_ID, id);
		expect(next).toHaveBeenCalled();
	});

	it.each([CORRELATION_ID, X_REQUEST_ID])(
		"should reuse the id of the %s header",
		(header) => {
			const { id, setHeader } = run({ [header]: "req-123" });

			expect(id).toBe("req-123");
			expect(setHeader).toHaveBeenCalledWith(CORRELATION_ID, "req-123");
		}
	);

	it("should expose the id via async context, across async boundaries", async () => {
		const seen: (string | undefined)[] = [];
		run({ [CORRELATION_ID]: "ctx-async" }, () => {
			seen.push(getCorrelationId());
			void Promise.resolve().then(() => seen.push(getCorrelationId()));
		});
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(seen).toEqual(["ctx-async", "ctx-async"]);
	});

	it("getBusCorrelationId only returns UUID ids", () => {
		const uuid = "550e8400-e29b-41d4-a716-446655440000";
		const busId = (id: string) =>
			runWithCorrelationId(CorrelationId.of(id), getBusCorrelationId);

		expect(busId(uuid)).toBe(uuid);
		expect(busId("ctx-1")).toBeUndefined();
		expect(getBusCorrelationId()).toBeUndefined();
	});
});
