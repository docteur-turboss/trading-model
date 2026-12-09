import {
	createAppError,
	ErrorCode,
	errorProp,
	isAppError,
	makeErrorCode,
	makeGuard,
	normalizeError,
} from "../../src/errors";

const deadLetterError = makeErrorCode(ErrorCode.DeadLetter);

describe("AppError", () => {
	it("is an Error carrying its code, told apart by its guard", () => {
		const error = makeErrorCode(ErrorCode.MessageManager)("test");
		expect(error).toBeInstanceOf(Error);
		expect(isAppError(error)).toBe(true);
		expect(error).toMatchObject({
			message: "test",
			code: "MessageManagerError",
		});
		expect(error.cause).toBeUndefined();
		expect(makeGuard(ErrorCode.MessageManager)(error)).toBe(true);
		expect(makeGuard(ErrorCode.Agent)(error)).toBe(false);
	});

	it("stores the cause and the dead-letter reason", () => {
		const cause = new Error("root");
		expect(createAppError("test", { cause }).cause).toBe(cause);
		const error = deadLetterError("msg", { reason: "why", cause });
		expect(error.reason).toBe("why");
		expect(error.cause).toBe(cause);
		expect(deadLetterError("msg").reason).toBeUndefined();
	});
});

describe("normalizeError", () => {
	it("returns an Error unchanged", () => {
		const error = new Error("test");
		expect(normalizeError(error)).toBe(error);
	});

	it.each([
		["something broke", "something broke"],
		[{ message: "object error" }, "object error"],
		[42, "Unknown error: 42"],
	])("wraps %p", (value, message) => {
		const result = normalizeError(value);
		expect(result).toBeInstanceOf(Error);
		expect(result.message).toBe(message);
	});
});

describe("errorProp", () => {
	it("is undefined for non-objects", () => {
		expect(errorProp("boom", "code")).toBeUndefined();
		expect(errorProp({ statusCode: 404 }, "statusCode")).toBe(404);
	});
});
