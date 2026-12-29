import http from "node:http";
import path from "node:path";
import { describe, expect, it, jest } from "@jest/globals";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { createWorkerRunner } from "../../../../../src/adapters/outbound/training-worker/worker-training-runner";
import type { Trainer } from "../../../../../src/application/trainer";
import { runInProcess } from "../../../../../src/application/training-session";
import { NoopGaTelemetry } from "../../../../../src/domain/genetic-algorithm/ga-telemetry";
import { MarketDataBuffer } from "../../../../../src/domain/market-data-buffer";
import { validateTrainingPrerequisites } from "../../../../../src/domain/training-prerequisite-validator";
import type { TrainingSettings } from "../../../../../src/domain/training-settings";
import { feedCandles } from "../../../../fixtures/market-data.fixture";
import { makeTrainer as makeBaseTrainer } from "../../../../fixtures/trainer-deps.fixture";
import { SETTINGS as BASE_SETTINGS } from "../../../../support/app-fixtures";

jest.mock("../../../../../src/config/metrics", () => {
	const metric = {
		set: jest.fn<(...args: any[]) => any>(),
		inc: jest.fn<(...args: any[]) => any>(),
		observe: jest.fn<(...args: any[]) => any>(),
	};
	return new Proxy({}, { get: () => metric });
});

const SETTINGS: TrainingSettings = {
	...BASE_SETTINGS,
	generations: 2,
	populationSize: 4,
	timeBudgetMs: 120_000,
	episodesPerIndividual: 1,
};
const SYMBOL = TradingSymbol.of("BTCUSDT");

const workerRunner = createWorkerRunner({
	file: path.join(
		__dirname,
		"../../../../../src/adapters/outbound/training-worker/training-worker.ts"
	),
	options: {
		execArgv: [
			"-r",
			"ts-node/register/transpile-only",
			"-r",
			path.join(__dirname, "../../../../support/resolve-workspace-src.cjs"),
		],
	},
});

function makeBuffer(): MarketDataBuffer {
	const buffer = new MarketDataBuffer({ maxSize: 600 } as never);
	feedCandles(buffer, "BTCUSDT", 500);
	return buffer;
}

function makeTrainer(runner: typeof runInProcess, telemetry?: object): Trainer {
	return makeBaseTrainer(makeBuffer(), {
		settings: SETTINGS,
		runner,
		...(telemetry && { telemetry: telemetry as never }),
	});
}

describe("worker training runner", () => {
	it("gives the same result as in-process with a fixed seed, and relays telemetry", async () => {
		const evaluated = jest.fn<(...args: any[]) => any>();
		const workerHeapUsed = jest.fn<(...args: any[]) => any>();
		const inProcess = await makeTrainer(runInProcess).train(SYMBOL);
		const inWorker = await makeTrainer(workerRunner, {
			...NoopGaTelemetry,
			genomeEvaluated: evaluated,
			workerHeapUsed,
		}).train(SYMBOL);

		expect(inProcess.success).toBe(true);
		expect(inWorker.success).toBe(true);
		if (!(inProcess.success && inWorker.success)) {
			return;
		}
		expect(inWorker.bestFitness).toBe(inProcess.bestFitness);
		expect(inWorker.generation).toBe(inProcess.generation);
		expect(inWorker.bestGenome.trainedWeights).toEqual(
			inProcess.bestGenome.trainedWeights
		);
		expect(evaluated).toHaveBeenCalled();
		expect(workerHeapUsed.mock.calls[0][0]).toBeGreaterThan(0);
		// Structured clone drops methods: the summary needs them (E2E regression).
		expect(inWorker.bestFitnessMeta?.pnlCurve?.sharpe()).toBe(
			inProcess.bestFitnessMeta?.pnlCurve?.sharpe()
		);
	}, 120_000);

	it("keeps serving HTTP while a session trains", async () => {
		const server = http.createServer((_req, res) => res.end("ok"));
		await new Promise<void>((r) => server.listen(0, r));
		const { port } = server.address() as { port: number };
		let worst = 0;
		let done = false;
		const probe = (async () => {
			while (!done) {
				const t = performance.now();
				await new Promise<void>((resolve, reject) =>
					http
						.get({ port }, (res) => {
							res.resume();
							res.on("end", resolve);
						})
						.on("error", reject)
				);
				worst = Math.max(worst, performance.now() - t);
				await new Promise((r) => setTimeout(r, 10));
			}
		})();
		await makeTrainer(workerRunner).train(SYMBOL);
		done = true;
		await probe;
		server.close();
		expect(worst).toBeLessThan(1000);
	}, 120_000);

	it("ends the session after the current generation once aborted (ADR-0044)", async () => {
		const settings = { ...SETTINGS, generations: 1000 };
		const validation = validateTrainingPrerequisites(
			makeBuffer(),
			() => false,
			SYMBOL,
			settings
		);
		if (!validation.ok) {
			throw new Error("not enough data");
		}
		const stop = new AbortController();
		const result = await workerRunner(
			validation.windowSets,
			settings,
			{ ...NoopGaTelemetry, generationStarted: () => stop.abort() },
			stop.signal
		);

		expect(result.generation).toBeGreaterThanOrEqual(1);
		expect(result.generation).toBeLessThan(1000);
		expect(result.bestGenome).toBeDefined();
	}, 120_000);

	it("revives the EpisodeScores of every symbols[*].bestFitnessMeta", async () => {
		const meta = "{rawScores:{_scores:[1,2,3]},pnlCurve:{_scores:[1,2,4]}}";
		const code = `require('node:worker_threads').parentPort.postMessage({type:'result',result:{generation:1,symbols:{BTCUSDT:{weights:new Float32Array(1),bestFitnessMeta:${meta}},ETHUSDT:{weights:new Float32Array(1)}}}})`;
		const runner = createWorkerRunner({
			file: code,
			options: { eval: true },
		});
		const { symbols } = await runner([], SETTINGS);
		const revived = symbols?.BTCUSDT?.bestFitnessMeta;
		expect(typeof revived?.rawScores.sharpe).toBe("function");
		expect(typeof revived?.pnlCurve?.sharpe).toBe("function");
		expect(symbols?.ETHUSDT?.bestFitnessMeta).toBeUndefined();
	});

	it("caps the worker heap", async () => {
		const code =
			"const w=require('node:worker_threads');w.parentPort.postMessage({type:'result',result:{limits:w.resourceLimits}})";
		const runner = createWorkerRunner({ file: code, options: { eval: true } });
		const result = (await runner([], SETTINGS)) as unknown as {
			limits: { maxOldGenerationSizeMb: number };
		};
		expect(result.limits.maxOldGenerationSizeMb).toBe(1024);
	});

	it("rejects when the worker fails", async () => {
		const failing = createWorkerRunner({
			file: "data:text/javascript,throw new Error('boom')",
		});
		await expect(failing([], SETTINGS)).rejects.toThrow("boom");
	});
});
