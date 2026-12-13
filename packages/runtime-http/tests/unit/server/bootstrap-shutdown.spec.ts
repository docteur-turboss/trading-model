import {
	type LoggerPort,
	NoopLogger,
	setLogger,
} from "@trading-model/contracts/logger-registry";
import {
	gracefulShutdown,
	hardShutdown,
} from "../../../src/bootstrap-shutdown";

function createMockServer() {
	return {
		close: jest.fn().mockResolvedValue(undefined),
	};
}

function createOptions(overrides: Record<string, unknown> = {}) {
	return {
		name: "test-service",
		createServer: jest.fn().mockReturnValue(createMockServer()),
		...overrides,
	};
}

const hang = () => new Promise<void>(() => {});
const slowStop = () => new Promise<void>((r) => setTimeout(r, 20_000));
let originalExitCode: typeof process.exitCode;

beforeEach(() => {
	originalExitCode = process.exitCode;
	jest.useFakeTimers();
	jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});

afterEach(() => {
	process.exitCode = originalExitCode;
	jest.clearAllTimers();
	jest.useRealTimers();
	jest.restoreAllMocks();
});

describe("hardShutdown", () => {
	it("should close the server, call onStop and set the exit code", () => {
		const server = createMockServer();
		const onStop = jest.fn();

		hardShutdown(42, server, createOptions({ onStop }));

		expect(server.close).toHaveBeenCalled();
		expect(onStop).toHaveBeenCalled();
		expect(process.exitCode).toBe(42);
	});

	describe("when a callback throws synchronously", () => {
		const warn = jest.fn<void, Parameters<LoggerPort["warn"]>>();

		beforeEach(() => {
			warn.mockClear();
			setLogger({ ...NoopLogger, warn });
		});

		afterEach(() => {
			setLogger(NoopLogger);
		});

		it.each([
			[
				"server.close",
				{
					close: jest.fn(() => {
						throw new Error("close boom");
					}),
				},
				{},
				"Server close during forced shutdown failed",
			],
			[
				"onStop",
				null,
				{
					onStop: jest.fn(() => {
						throw new Error("stop boom");
					}),
				},
				"onStop callback failed during forced shutdown",
			],
		])(
			"should not fail when %s throws",
			async (_name, server, overrides, message) => {
				expect(() =>
					hardShutdown(3, server as never, createOptions(overrides))
				).not.toThrow();
				expect(process.exitCode).toBe(3);
				await Promise.resolve();
				await Promise.resolve();
				expect(warn).toHaveBeenCalledWith(
					message,
					expect.objectContaining({ context: expect.anything() })
				);
				jest.advanceTimersByTime(4999);
				expect(process.exit).not.toHaveBeenCalled();
				jest.advanceTimersByTime(1);
				expect(process.exit).toHaveBeenCalledWith(3);
			}
		);
	});
});

describe("gracefulShutdown", () => {
	it("should close the server and call onStop when shutdown succeeds", async () => {
		const server = createMockServer();
		const onStop = jest.fn();

		await gracefulShutdown("SIGTERM", server, createOptions({ onStop }));

		expect(server.close).toHaveBeenCalled();
		expect(onStop).toHaveBeenCalled();
		expect(process.exitCode).toBe(originalExitCode);
		expect(process.exit).toHaveBeenCalledWith(0);
	});

	it.each([
		["server close", new Error("close failed"), undefined],
		["onStop", undefined, new Error("stop failed")],
	])(
		"should still run onStop and exit 1 when %s rejects",
		async (_name, closeError, stopError) => {
			const server = createMockServer();
			const onStop = jest.fn<Promise<void>, []>().mockResolvedValue();
			if (closeError) {
				server.close.mockRejectedValue(closeError);
			}
			if (stopError) {
				onStop.mockRejectedValue(stopError);
			}

			await gracefulShutdown("SIGTERM", server, createOptions({ onStop }));

			expect(onStop).toHaveBeenCalled();
			expect(process.exit).toHaveBeenCalledWith(1);
		}
	);

	it("should give onStop its own budget when server close times out", async () => {
		const promise = gracefulShutdown(
			"SIGTERM",
			{ close: jest.fn(hang) },
			createOptions({
				onStop: slowStop,
				shutdown: { onStopTimeoutMs: 30_000, deadlineMs: 40_000 },
			})
		);

		await jest.advanceTimersByTimeAsync(24_999);
		expect(process.exit).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1);
		await promise;

		expect(process.exit).toHaveBeenCalledWith(1);
	});

	it("should wait for in-flight requests up to the close timeout", async () => {
		const close = () => new Promise<void>((r) => setTimeout(r, 4000));

		const promise = gracefulShutdown("SIGTERM", { close }, createOptions());
		await jest.advanceTimersByTimeAsync(4000);
		await promise;

		expect(process.exitCode).toBe(originalExitCode);
		expect(process.exit).toHaveBeenCalledWith(0);
	});

	it.each([
		["bound an onStop that never settles", hang, undefined, 3000, 1],
		[
			"wait onStopTimeoutMs for a slow onStop",
			slowStop,
			{ onStopTimeoutMs: 30_000, deadlineMs: 40_000 },
			20_000,
			0,
		],
	])("should %s", async (_name, onStop, shutdown, elapsed, code) => {
		const promise = gracefulShutdown(
			"SIGTERM",
			null,
			createOptions({ onStop, shutdown })
		);

		await jest.advanceTimersByTimeAsync(elapsed - 1);
		expect(process.exit).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1);
		await promise;

		expect(process.exit).toHaveBeenCalledWith(code);
	});

	it("should force exit 1 at the deadline when everything hangs", async () => {
		void gracefulShutdown(
			"SIGTERM",
			{ close: jest.fn(hang) },
			createOptions({ onStop: hang, shutdown: { onStopTimeoutMs: 60_000 } })
		);

		await jest.advanceTimersByTimeAsync(8000 + 5000);

		expect(process.exit).toHaveBeenCalledWith(1);
	});

	it("should call onStop once when hardShutdown follows", async () => {
		const onStop = jest.fn();
		const options = createOptions({ onStop });

		await gracefulShutdown("SIGTERM", null, options);
		hardShutdown(1, null, options);

		expect(onStop).toHaveBeenCalledTimes(1);
	});
});
