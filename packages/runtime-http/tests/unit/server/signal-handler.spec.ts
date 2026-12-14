import {
	removeProcessHandlers,
	setupProcessHandlers,
} from "../../../src/signal-handler";

const EVENTS = ["SIGTERM", "SIGINT", "uncaughtException", "unhandledRejection"];

describe("signal-handler", () => {
	const shutdown = jest.fn<Promise<void>, [string]>();
	const hardShutdown = jest.fn();
	const setup = () => setupProcessHandlers(shutdown, hardShutdown);

	beforeEach(() => {
		removeProcessHandlers();
		jest.restoreAllMocks();
		jest.resetAllMocks();
		shutdown.mockResolvedValue();
	});

	it("registers the four handlers once, and again only after removal", () => {
		const on = jest.spyOn(process, "on");
		const removeListener = jest.spyOn(process, "removeListener");

		setup();
		setup();
		expect(on.mock.calls.map((call) => call[0])).toEqual(EVENTS);

		removeProcessHandlers();
		for (const event of EVENTS) {
			expect(removeListener).toHaveBeenCalledWith(event, expect.any(Function));
		}
		setup();
		expect(on).toHaveBeenCalledTimes(8);
	});

	it.each([
		["SIGTERM", shutdown, "SIGTERM"],
		["SIGINT", shutdown, "SIGINT"],
		["uncaughtException", hardShutdown, 1],
		["unhandledRejection", hardShutdown, 1],
	])("handles %s", (event, callback, argument) => {
		// Captured rather than emitted: Jest owns the real error events.
		const on = jest.spyOn(process, "on").mockImplementation(() => process);
		setup();
		const handler = on.mock.calls.find((call) => call[0] === event)?.[1];

		handler?.(new Error("test error"));

		expect(callback).toHaveBeenCalledWith(argument);
	});

	it("should ignore a second SIGTERM while shutting down", () => {
		setup();

		process.emit("SIGTERM");
		process.emit("SIGTERM");

		expect(shutdown).toHaveBeenCalledTimes(1);
	});
});
