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

describe("correlationIdMiddleware", () => {
	it("should generate a UUID when no header exists", () => {
		const req = { headers: {} } as Request;
		const res = {
			setHeader: jest.fn<(...args: any[]) => any>(),
		} as unknown as Response;
		const next = jest.fn<(...args: any[]) => any>() as NextFunction;

		correlationIdMiddleware(req, res, next);

		expect(req.correlationId).toBeDefined();
		expect(typeof req.correlationId).toBe("string");
		expect(req.correlationId.length).toBeGreaterThan(0);
		expect(res.setHeader).toHaveBeenCalledWith(
			HTTP_HEADERS.CORRELATION_ID,
			req.correlationId
		);
		expect(next).toHaveBeenCalled();
	});

	it("should use existing correlation-id header", () => {
		const req = {
			headers: { [HTTP_HEADERS.CORRELATION_ID]: "existing-id" },
		} as unknown as Request;
		const res = {
			setHeader: jest.fn<(...args: any[]) => any>(),
		} as unknown as Response;
		const next = jest.fn<(...args: any[]) => any>() as NextFunction;

		correlationIdMiddleware(req, res, next);

		expect(req.correlationId).toBe("existing-id");
		expect(res.setHeader).toHaveBeenCalledWith(
			HTTP_HEADERS.CORRELATION_ID,
			"existing-id"
		);
	});

	it.each([
		["too long", "a".repeat(65)],
		["with forbidden characters", 'bad id"\n{x}'],
	])("should replace an incoming id %s", (_label, bad) => {
		const req = {
			headers: { [HTTP_HEADERS.CORRELATION_ID]: bad },
		} as unknown as Request;
		const res = {
			setHeader: jest.fn<(...args: any[]) => any>(),
		} as unknown as Response;

		correlationIdMiddleware(
			req,
			res,
			jest.fn<(...args: any[]) => any>() as NextFunction
		);

		expect(req.correlationId).not.toBe(bad);
		expect(req.correlationId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("should use x-request-id as fallback header", () => {
		const req = {
			headers: { [HTTP_HEADERS.X_REQUEST_ID]: "req-123" },
		} as unknown as Request;
		const res = {
			setHeader: jest.fn<(...args: any[]) => any>(),
		} as unknown as Response;
		const next = jest.fn<(...args: any[]) => any>() as NextFunction;

		correlationIdMiddleware(req, res, next);

		expect(req.correlationId).toBe("req-123");
	});

	it("should expose the correlation id via async context", () => {
		const req = {
			headers: { [HTTP_HEADERS.CORRELATION_ID]: "ctx-456" },
		} as unknown as Request;
		const res = {
			setHeader: jest.fn<(...args: any[]) => any>(),
		} as unknown as Response;
		let observed: string | undefined;
		const next = jest.fn((..._args: any[]) => {
			observed = getCorrelationId();
		}) as NextFunction;

		correlationIdMiddleware(req, res, next);

		expect(observed).toBe("ctx-456");
	});

	it("should propagate the correlation id across async boundaries", async () => {
		const req = {
			headers: { [HTTP_HEADERS.CORRELATION_ID]: "ctx-async" },
		} as unknown as Request;
		const res = {
			setHeader: jest.fn<(...args: any[]) => any>(),
		} as unknown as Response;
		let observed: string | undefined;
		const next = jest.fn((..._args: any[]) => {
			void (async () => {
				await Promise.resolve();
				observed = getCorrelationId();
			})();
		}) as NextFunction;

		correlationIdMiddleware(req, res, next);
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(observed).toBe("ctx-async");
	});

	it("getBusCorrelationId only returns UUID ids", () => {
		const uuid = "550e8400-e29b-41d4-a716-446655440000";

		expect(
			runWithCorrelationId(CorrelationId.of(uuid), getBusCorrelationId)
		).toBe(uuid);
		expect(
			runWithCorrelationId(CorrelationId.of("ctx-1"), getBusCorrelationId)
		).toBeUndefined();
		expect(getBusCorrelationId()).toBeUndefined();
	});
});
