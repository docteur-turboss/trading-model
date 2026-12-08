import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import {
	configurationError,
	ErrorCode,
	makeErrorCode,
} from "@trading-model/contracts/errors";
import { logger } from "@trading-model/runtime-http/logger";
import { ResponseProtocol } from "../../src/response-protocol";

const serviceNotFoundError = makeErrorCode(ErrorCode.Agent, 404);
const serviceUnreachableError = makeErrorCode(ErrorCode.MessageManager, 410);

describe("ResponseProtocol", () => {
	let req: any;
	let res: any;
	let next: jest.Mock<(...args: any[]) => any>;

	afterEach(() => {
		jest.restoreAllMocks();
	});

	beforeEach(() => {
		req = { originalUrl: "/test", method: "GET", ip: "127.0.0.1" };
		res = {
			status: jest.fn<(...args: any[]) => any>().mockReturnThis(),
			type: jest.fn<(...args: any[]) => any>().mockReturnThis(),
			json: jest.fn<(...args: any[]) => any>().mockReturnThis(),
			send: jest.fn<(...args: any[]) => any>().mockReturnThis(),
		};
		next = jest.fn<(...args: any[]) => any>();
	});

	const handle = (err: unknown) =>
		ResponseProtocol(err as Error, req, res, next);
	const spyLog = (level: "error" | "warn") =>
		jest.spyOn(logger, level).mockImplementation(() => logger);

	it("logs Server error on a 5xx with the correlationId and the path only, never the query string", () => {
		const spy = spyLog("error");
		req.correlationId = "corr-5xx";
		req.originalUrl = "/v1/x?accessToken=abc&signature=def";
		handle(new Error("boom"));
		expect(spy).toHaveBeenCalledWith(
			"Server error",
			expect.objectContaining({
				context: expect.objectContaining({
					correlationId: "corr-5xx",
					url: "/v1/x",
				}),
			})
		);
	});

	it.each([
		[serviceNotFoundError("Service not found"), 404, "Service not found"],
		[serviceUnreachableError("Service down"), 410, "Service down"],
		// unknown error: its message is hidden
		[new Error("ECONNREFUSED 10.0.0.5"), 500, "Internal server error"],
		[configurationError("Config error"), 500, "Config error"],
		// pre-formatted response objects
		[{ status: 418, data: "teapot" }, 418, "teapot"],
		[{ status: 500, data: "Internal error" }, 500, "Internal error"],
		[{ status: 401, data: { error: "Missing token" } }, 401, "Missing token"],
	])("answers %o with %i", (err, status, error) => {
		handle(err);
		expect(res.status).toHaveBeenCalledWith(status);
		expect(res.json).toHaveBeenCalledWith({ error });
		expect(next).not.toHaveBeenCalled();
	});

	it.each([
		[400, "Invalid request body"],
		[413, "Request body too large"],
	])(
		"should answer %i for a body-parser error without a Server error log",
		(status, error) => {
			const spy = spyLog("error");
			const err = new Error("Unexpected token { in JSON");
			handle(Object.assign(err, { status, expose: true }));
			expect(res.status).toHaveBeenCalledWith(status);
			expect(res.json).toHaveBeenCalledWith({ error });
			expect(spy).not.toHaveBeenCalled();
		}
	);

	it("logs a warn with correlationId and path on a 4xx, nothing on a 404", () => {
		const spy = spyLog("warn");
		req.correlationId = "corr-4xx";
		req.originalUrl = "/v1/x?token=abc";
		handle(makeErrorCode(ErrorCode.Agent, 400)("bad input"));
		expect(spy).toHaveBeenCalledWith("Client error", {
			context: {
				message: "bad input",
				correlationId: "corr-4xx",
				url: "/v1/x",
				method: "GET",
				status: 400,
			},
		});
		spy.mockClear();
		handle(serviceNotFoundError("nope"));
		expect(spy).not.toHaveBeenCalled();
	});
});
