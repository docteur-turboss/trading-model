jest.mock("../../src/signal-handler", () => ({
	setupProcessHandlers: jest.fn(),
}));

jest.mock("../../src/bootstrap-shutdown", () => ({
	...jest.requireActual("../../src/bootstrap-shutdown"),
	hardShutdown: jest.fn(),
}));

import {
	NoopLogger,
	setLogger,
} from "@trading-model/contracts/logger-registry";
import { createBootstrap } from "../../src/bootstrap";
import { hardShutdown } from "../../src/bootstrap-shutdown";
import { setupProcessHandlers } from "../../src/signal-handler";

function createMockServer() {
	return {
		close: jest.fn().mockResolvedValue(undefined),
	};
}

const flush = () => new Promise((r) => setImmediate(r));

function spyLogger() {
	const logger = {
		info: jest.fn(),
		error: jest.fn(),
		warn: jest.fn(),
		debug: jest.fn(),
	};
	setLogger(logger as never);
	return logger;
}

function bootstrapWith(overrides: Record<string, unknown>) {
	return createBootstrap({
		name: "svc",
		createServer: () => createMockServer(),
		...overrides,
	});
}

describe("createBootstrap", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		setLogger(NoopLogger);
		jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	});

	it("installs the process handlers and returns a shutdown that runs onStop", async () => {
		const onStop = jest.fn();

		const { shutdown } = bootstrapWith({ onStop });
		await shutdown("SIGTERM");

		expect(setupProcessHandlers).toHaveBeenCalledTimes(1);
		expect(setupProcessHandlers).toHaveBeenCalledWith(
			expect.any(Function),
			expect.any(Function)
		);
		expect(onStop).toHaveBeenCalled();
	});

	it("awaits an async onStart before logging success", async () => {
		const logger = spyLogger();
		const success = ["Service started successfully", expect.anything()];
		let release!: () => void;
		const onStart = jest.fn(
			() =>
				new Promise<void>((r) => {
					release = r;
				})
		);

		bootstrapWith({ onStart });
		await flush();
		expect(onStart).toHaveBeenCalledTimes(1);
		expect(logger.info).not.toHaveBeenCalledWith(...success);
		release();
		await flush();
		expect(logger.info).toHaveBeenCalledWith(...success);
	});

	it("routes a rejected onStart to the bootstrap error path", async () => {
		const logger = spyLogger();

		bootstrapWith({
			onStart: async () => {
				throw new Error("boom");
			},
		});
		await flush();

		expect(logger.error).toHaveBeenCalledWith(
			"Fatal error during service bootstrap",
			expect.anything()
		);
		expect(hardShutdown).toHaveBeenCalledWith(
			1,
			expect.anything(),
			expect.anything()
		);
	});
});

describe("createBootstrap logging via the registry", () => {
	it("is silent without a registered logger, then logs through the HTTP logger once registered", () => {
		process.env.LOG_LEVEL = "info";
		jest.isolateModules(() => {
			const {
				setLogger,
				NoopLogger,
			} = require("@trading-model/contracts/logger-registry");
			const { createBootstrap: bootstrap } = require("../../src/bootstrap");
			const info = jest.spyOn(console, "info").mockImplementation(() => {});
			const opts = { name: "svc", createServer: () => createMockServer() };
			setLogger(NoopLogger);
			bootstrap(opts);
			expect(info).not.toHaveBeenCalled();
			// importing the HTTP logger registers it (setLogger at import time)
			require("../../src/logger");
			bootstrap(opts);
			expect(info).toHaveBeenCalledWith(
				expect.stringContaining("Bootstrapping service")
			);
			info.mockRestore();
		});
	});
});
