import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import {
	type BootstrapOptions,
	gracefulShutdown,
	hardShutdown,
} from "./bootstrap-shutdown";
import type { HttpServer } from "./shared/server-types";
import { setupProcessHandlers } from "./signal-handler";

export function createBootstrap(options: BootstrapOptions): {
	shutdown: (signal: string) => Promise<void>;
} {
	let server: HttpServer | null = null;
	const doHardShutdown = (code: number) => hardShutdown(code, server, options);
	const doShutdown = (signal: string) =>
		gracefulShutdown(signal, server, options);
	setupProcessHandlers(doShutdown, doHardShutdown);
	const context = { name: options.name };
	getLogger().info("Bootstrapping service", { context });
	void (async () => {
		try {
			server = await options.createServer();
			await options.onStart?.();
			getLogger().info("Service started successfully", { context });
		} catch (err) {
			getLogger().error("Fatal error during service bootstrap", {
				context: { err: normalizeError(err) },
			});
			doHardShutdown(1);
		}
	})();
	return { shutdown: doShutdown };
}
