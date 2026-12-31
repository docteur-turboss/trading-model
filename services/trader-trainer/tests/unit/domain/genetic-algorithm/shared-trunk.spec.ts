import { describe, expect, it, jest } from "@jest/globals";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { runInProcess } from "../../../../src/application/training-session";
import * as pipeline from "../../../../src/domain/genetic-algorithm/evaluation-pipeline";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import { GenerationProcessor } from "../../../../src/domain/genetic-algorithm/generation-processor";
import { MAX_ARCHIVE_MEMBERS } from "../../../../src/domain/genetic-algorithm/pareto/archive";
import { createInitialPopulation } from "../../../../src/domain/genetic-algorithm/population-builder";
import { makeSeededBackendFactory } from "../../../../src/domain/genetic-algorithm/rl-backend";
import {
	type PooledReplay,
	rotatingWindowSets,
	trunkSha256,
	withHeadOf,
} from "../../../../src/domain/genetic-algorithm/shared-trunk";
import { MarketDataBuffer } from "../../../../src/domain/market-data-buffer";
import {
	buildModelManifest,
	type NewModelArtifact,
} from "../../../../src/domain/model-artifact";
import type { TrainingSessionResult } from "../../../../src/domain/ports/training-runner.port";
import { symbolsPerGeneration } from "../../../../src/domain/training-settings";
import { feedCandles } from "../../../fixtures/market-data.fixture";
import { makeTrainer } from "../../../fixtures/trainer-deps.fixture";
import { SETTINGS as APP_SETTINGS } from "../../../support/app-fixtures";

const SETTINGS = {
	...APP_SETTINGS,
	generations: 2,
	populationSize: 4,
	timeBudgetMs: 120_000,
	episodesPerIndividual: 1,
};
const A = TradingSymbol.of("BTCUSDT");
const B = TradingSymbol.of("ETHUSDT");

async function run(group: boolean, options: { failSave?: string } = {}) {
	const buffer = new MarketDataBuffer({ maxSize: 600 } as never);
	feedCandles(buffer, "BTCUSDT", 500);
	feedCandles(buffer, "ETHUSDT", 500);
	const saved: NewModelArtifact[] = [];
	let session: TrainingSessionResult | undefined;
	const models = {
		latest: async () => undefined,
		list: async () => [],
		count: async () => 0,
		save: async (artifact: NewModelArtifact) => {
			if (artifact.symbol === options.failSave) {
				throw new Error("disk full");
			}
			saved.push(artifact);
			return { version: "v", sha256: "0".repeat(64), createdAt: "2026-01-01" };
		},
	};
	const trainer = makeTrainer(buffer, {
		settings: SETTINGS,
		runner: async (...args) => {
			if (args[1].analyst) {
				throw new Error("hierarchy off");
			}
			session = await runInProcess(...args);
			return session;
		},
		models: models as never,
	});
	const result = group
		? await trainer.trainGroup([A, B])
		: await trainer.train(A);
	return { saved, result, session: session as TrainingSessionResult };
}

describe("FEATURE_SHARED_TRUNK", () => {
	it("flag off: same published genome as before the change (reference computed on development)", async () => {
		const { saved, result } = await run(false);
		expect(result.success).toBe(true);
		const [first] = saved;
		expect(saved).toHaveLength(1);
		expect(first.components).toBeUndefined();
		expect(Object.keys(first.bestGenome).sort()).toEqual([
			"crossover",
			"gaControl",
			"generation",
			"id",
			"mutation",
			"network",
			"rl",
			"trainedWeights",
		]);
		const weights = Array.from(first.weights);
		expect(weights).toHaveLength(3459);
		expect(weights.slice(0, 6).map((w) => Number(w.toFixed(4)))).toEqual([
			0.8164, -0.7885, 0.9385, -0.1851, 0.0995, -0.0778,
		]);
		expect(weights.reduce((a, b) => a + b, 0)).toBeCloseTo(-75.257, 2);
	}, 120_000);

	it("flag on: one asset model per symbol, same trunk component, reloaded output = training output", async () => {
		const { saved, session } = await run(true);
		expect(saved.map((model) => model.symbol)).toEqual(["BTCUSDT", "ETHUSDT"]);
		const [a, b] = saved;
		const genome = a.bestGenome;
		expect(a.components).toEqual(b.components);
		expect(a.components?.[0].sha256).toBe(trunkSha256(a.weights, genome));
		expect(trunkSha256(b.weights, genome)).toBe(a.components?.[0].sha256);
		expect(Array.from(a.weights)).not.toEqual(Array.from(b.weights));

		const { inputDim } = session.bestGenome.network;
		const input = new FeatureVector(
			Float32Array.from({ length: inputDim - 1 }, (_v, i) => Math.sin(i + 1))
		);
		for (const model of saved) {
			// What the GA trained and scored: the group genome with this symbol's head.
			const trained = makeSeededBackendFactory(7)(
				withHeadOf(session.bestGenome, model.symbol)
			);
			const reloaded = makeSeededBackendFactory(99)(genome);
			reloaded.setWeights(model.weights);
			expect(Array.from(reloaded.forwardPass(input))).toEqual(
				Array.from(trained.forwardPass(input))
			);
		}
		const manifest = buildModelManifest(a, {
			version: "v",
			createdAt: new Date(0),
			sha256: "0",
		});
		expect(manifest.components).toEqual(a.components);
		expect(manifest.genome).not.toHaveProperty("heads");
	}, 120_000);

	it("flag on: one symbol failing to store does not stop the others", async () => {
		const { saved, result } = await run(true, { failSave: "BTCUSDT" });
		expect(result.success).toBe(true);
		expect(saved.map((model) => model.symbol)).toEqual(["ETHUSDT"]);
	}, 120_000);
});

describe("pooled replay", () => {
	const genome = () => {
		const base = createDefaultGenome("pooled");
		const weights = makeSeededBackendFactory(1)(base).getWeights();
		return { ...base, trainedWeights: weights };
	};

	it("a transition updates the head of its symbol, not the one of another", () => {
		const start = genome();
		const pooled: PooledReplay = { symbol: "A", genome: start };
		const backend = makeSeededBackendFactory(1)(start, pooled);
		const { inputDim, outputDim, hiddenLayers } = start.network;
		const headLength =
			(hiddenLayers[hiddenLayers.length - 1].neurons + 1) * outputDim;
		const head = () => backend.getWeights().slice(-headLength);
		const initial = head();
		const state = new Float32Array(inputDim).fill(0.5);
		backend.remember({
			state,
			action: 0,
			reward: 5,
			nextState: state,
			done: true,
		});
		pooled.symbol = "B";
		backend.replay(1, 0.9);
		expect(pooled.genome.heads?.A).not.toEqual(initial);
		// B's head stays on the network, untouched.
		expect(head()).toEqual(initial);
	});

	it.each([
		["off: one symbol after the other", false, "AABBCC"],
		["on: symbols alternate at one fold, one buffer", true, "ABCABC"],
	])("%s", async (_name, encoderGene, order) => {
		const [base] = createInitialPopulation({
			...createDefaultGenome("base").gaControl,
			encoderGene,
		});
		const real = makeSeededBackendFactory(1);
		const buffers = new Set<unknown>();
		let steps = "";
		const factory = (
			genome: Parameters<typeof real>[0],
			pooled?: PooledReplay
		) => {
			const backend = real(genome, pooled);
			if (pooled) {
				buffers.add(pooled.experience);
			}
			return {
				...backend,
				step: (...args: Parameters<typeof backend.step>) => {
					// Price 9 is the validation segment.
					steps += ["A", "B", "C"][Number(args[0].price) - 1] ?? "";
					return backend.step(...args);
				},
			};
		};
		const step = (price: number) => ({
			price,
			features: new FeatureVector(new Float32Array(base.network.inputDim - 1)),
		});
		const windowSets = ["A", "B", "C"].map((symbol, index) => ({
			symbol,
			train: [step(index + 1), step(index + 1)],
			validation: [step(9)],
		}));

		await pipeline.evaluateGenomeAllWindows(
			base,
			windowSets as any,
			factory as any
		);

		expect(steps).toBe(order);
		expect(buffers.size).toBe(encoderGene ? 1 : 0);
	});
});

describe("symbolsPerGeneration", () => {
	it("defaults to max(1, floor(N / 3)), refuses k above N", () => {
		expect(symbolsPerGeneration(0, 10)).toBe(3);
		expect(symbolsPerGeneration(0, 2)).toBe(1);
		expect(symbolsPerGeneration(10, 10)).toBe(10);
		expect(() => symbolsPerGeneration(11, 10)).toThrow(/\[1, 10\]/);
	});
});

describe("rotatingWindowSets", () => {
	const sets = ["A", "B", "C", "D", "E"].map((symbol) => ({ symbol }));
	const pick = (k: number | undefined, seed: number, generation: number) =>
		rotatingWindowSets(sets, k, seed, generation).map((ws) => ws.symbol);

	it("k = N, absent or without symbols: every window, same array", () => {
		expect(rotatingWindowSets(sets, 5, 0, 3)).toBe(sets);
		expect(rotatingWindowSets(sets, undefined, 0, 3)).toBe(sets);
		const plain = [{ id: 1 } as { symbol?: string }];
		expect(rotatingWindowSets(plain, 1, 0, 1)).toBe(plain);
	});

	it("k < N: deterministic, k symbols, each seen the same number of times to one", () => {
		const counts = new Map<string, number>();
		for (let generation = 1; generation <= 12; generation++) {
			const picked = pick(2, 7, generation);
			expect(picked).toEqual(pick(2, 7, generation));
			expect(picked).toHaveLength(2);
			for (const symbol of picked) {
				counts.set(symbol as string, (counts.get(symbol as string) ?? 0) + 1);
			}
		}
		const seen = [...counts.values()];
		expect(Math.max(...seen) - Math.min(...seen)).toBeLessThanOrEqual(1);
		expect(counts.size).toBe(5);
	});
});

describe("selectOnAllSymbols", () => {
	it("k < N: the archive keeps every genome, without its metrics", () => {
		const windowSets = ["A", "B"].map((symbol) => ({ symbol })) as any[];
		const processor = new GenerationProcessor({
			windowSets,
			symbolsPerGeneration: 1,
		} as any);
		const archive = (processor as any)._archive;
		const count = 2 * MAX_ARCHIVE_MEMBERS;
		for (let idx = 0; idx < count; idx++) {
			archive.update(
				[createDefaultGenome("g")],
				[{ avgPnl: idx, sharpe: -idx, negFlops: 0 }],
				[{ fitness: idx, meta: { pnlCurve: [] } }]
			);
		}
		expect(archive.members).toHaveLength(count);
		expect(archive.best().meta).toBeUndefined();
	});

	it("k < N: publishes the archive member best on all symbols, not on its slice", async () => {
		const windowSets = ["A", "B", "C"].map((symbol) => ({ symbol })) as any[];
		const cfg = { windowSets, symbolsPerGeneration: 1 } as any;
		const [lucky, robust] = [
			createDefaultGenome("a"),
			createDefaultGenome("b"),
		];
		const processor = new GenerationProcessor(cfg);
		(processor as any)._archive.update(
			[lucky, robust],
			[
				{ avgPnl: 9, sharpe: 0, negFlops: 0 },
				{ avgPnl: 1, sharpe: 9, negFlops: 0 },
			],
			[{ fitness: 9 }, { fitness: 1 }]
		);
		expect(processor.archiveBest?.genome).toBe(lucky);
		const score = new Map([
			[lucky, 0],
			[robust, 5],
		]);
		const spy = jest
			.spyOn(pipeline, "evaluateGenomeAllWindows")
			.mockImplementation(((genome: any, sets: any[]) => {
				expect(sets).toBe(windowSets);
				return Promise.resolve({
					updatedGenome: genome,
					meta: { efficiencyScore: score.get(genome) },
					objectives: {},
				});
			}) as any);
		await processor.selectOnAllSymbols();
		expect(processor.archiveBest?.genome).toBe(robust);
		expect(processor.archiveBest?.fitness).toBe(5);
		// Budget spent: one member is scored, no more.
		spy.mockClear();
		await processor.selectOnAllSymbols(0);
		expect(spy).toHaveBeenCalledTimes(1);
		// Signal aborted while the first member is scored: no second one.
		const controller = new AbortController();
		cfg.signal = controller.signal;
		spy.mockClear();
		spy.mockImplementation(((genome: any) => {
			setImmediate(() => controller.abort());
			return Promise.resolve({
				updatedGenome: genome,
				meta: { efficiencyScore: 0 },
			});
		}) as any);
		await processor.selectOnAllSymbols();
		expect(spy).toHaveBeenCalledTimes(1);
		spy.mockRestore();
	});
});
