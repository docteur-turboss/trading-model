import { describe, expect, it, jest } from "@jest/globals";
import { catchSync } from "@trading-model/runtime-http/catch-error";

const mock = () => jest.fn<(...args: any[]) => any>();

describe("catchSync", () => {
	const req = {} as any;
	const res = {} as any;

	it("should call the handler with req, res, next and not call next itself", async () => {
		const handler = mock();
		const next = mock();

		await catchSync(handler as any)(req, res, next);

		expect(handler).toHaveBeenCalledWith(req, res, next);
		expect(next).not.toHaveBeenCalled();
	});

	const error = new Error("boom");

	it.each([
		[
			"synchronous",
			() => {
				throw error;
			},
		],
		["asynchronous", () => Promise.reject(error)],
	])("should forward %s errors to next", async (_case, handler) => {
		const next = mock();

		await catchSync(handler)(req, res, next);

		expect(next).toHaveBeenCalledWith(error);
	});

	it("should send a returned ResponseObject via res", async () => {
		const reply = {
			status: mock().mockReturnThis(),
			set: mock().mockReturnThis(),
			type: mock().mockReturnThis(),
			send: mock().mockReturnThis(),
		};
		const next = mock();
		const handler = () => ({ status: 201, data: { id: "abc" } });

		await catchSync(handler as any)(req, reply as any, next);

		expect(reply.status).toHaveBeenCalledWith(201);
		expect(reply.send).toHaveBeenCalledWith({ id: "abc" });
		expect(reply.type).toHaveBeenCalledWith("json");
		expect(reply.set).toHaveBeenCalledWith({});
		expect(next).not.toHaveBeenCalled();
	});
});
