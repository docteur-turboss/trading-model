import path from "node:path";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import type { GenomeFitnessMeta } from "../../../domain/genetic-algorithm/genome-fitness";
import type {
	TrainingRunner,
	TrainingSessionResult,
} from "../../../domain/ports/training-runner.port";
import {
	encodeWindowSets,
	type StopMessage,
	transferList,
	type WorkerMessage,
} from "./messages";

/**
 * The worker has its own V8 heap, outside the main `--max-old-space-size` (640 MB,
 * values.yaml / docker-compose.yml). The main heap holds ~110 MB at the default
 * window (145000 bars x 2 symbols: buffer, window sets, wire steps; measured with
 * `v8.getHeapStatistics()`, ~55 MB per symbol). 640 + 1024 = 1664 MB leaves
 * ~380 MB of the 2 GiB container limit for the young generations (~100 MB for both
 * isolates), the Node base, the transferred Float32Arrays (~21 MB) and stacks.
 */
const WORKER_MAX_OLD_GENERATION_MB = 1024;

/** `postMessage` clones data only: the `EpisodeScores` come back without methods. */
function reviveMeta(
	meta: GenomeFitnessMeta | undefined
): GenomeFitnessMeta | undefined {
	if (!meta) {
		return meta;
	}
	return {
		...meta,
		rawScores: EpisodeScores.revive(meta.rawScores),
		...(meta.pnlCurve ? { pnlCurve: EpisodeScores.revive(meta.pnlCurve) } : {}),
	};
}

/**
 * Runs a training session in a worker thread so the CPU-bound GA never blocks
 * the event loop that serves the API (issue #508). The worker gets a copy of the
 * market windows and settings (same seeds, so the same result as in-process) and
 * sends back its telemetry events and the final result.
 *
 * `overrides` lets tests point at the TypeScript worker; production uses the
 * compiled file next to this one.
 */
export function createWorkerRunner(overrides?: {
	file: string;
	options?: WorkerOptions;
}): TrainingRunner {
	return (windowSets, settings, telemetry, signal) =>
		new Promise<TrainingSessionResult>((resolve, reject) => {
			const wire = encodeWindowSets(windowSets);
			const options = {
				workerData: { windowSets: wire, settings },
				transferList: transferList(wire),
				resourceLimits: {
					maxOldGenerationSizeMb: WORKER_MAX_OLD_GENERATION_MB,
				},
			};
			const worker = overrides
				? new Worker(overrides.file, { ...overrides.options, ...options })
				: new Worker(
						path.join(
							__dirname,
							"../../inbound/training-worker/training-worker.js"
						),
						options
					);
			const stop = (): void =>
				worker.postMessage({ type: "stop" } satisfies StopMessage);
			signal?.addEventListener("abort", stop, { once: true });
			if (signal?.aborted) {
				stop();
			}
			let settled = false;
			const settle = (fn: () => void): void => {
				if (!settled) {
					settled = true;
					signal?.removeEventListener("abort", stop);
					fn();
				}
			};
			worker.on("message", (message: WorkerMessage) => {
				if (message.type === "telemetry") {
					const hook = telemetry?.[message.method] as
						| ((...args: unknown[]) => void)
						| undefined;
					hook?.(...message.args);
				} else if (message.type === "result") {
					settle(() => {
						const result = message.result as TrainingSessionResult;
						resolve({
							...result,
							bestFitnessMeta: reviveMeta(result.bestFitnessMeta),
							...(result.symbols && {
								symbols: Object.fromEntries(
									Object.entries(result.symbols).map(([symbol, entry]) => [
										symbol,
										{
											...entry,
											bestFitnessMeta: reviveMeta(entry.bestFitnessMeta),
										},
									])
								),
							}),
						});
					});
				} else {
					const err = new Error(message.message);
					err.stack = message.stack ?? err.stack;
					settle(() => reject(err));
				}
			});
			worker.on("error", (err) => settle(() => reject(err)));
			worker.on("exit", (code) =>
				settle(() =>
					reject(new Error(`Training worker exited with code ${code}`))
				)
			);
		});
}

export const runInWorker: TrainingRunner = createWorkerRunner();
