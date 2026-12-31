import { describe, expect, it, jest } from "@jest/globals";
import { holdReferencePnl } from "@trading-model/model-runtime/env/multi-asset-wallet";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { FEATURE_LAYOUT } from "@trading-model/model-runtime/feature-vector-codec";
import { replayModel } from "@trading-model/model-runtime/replay";
import {
	barsPerYear,
	segmentRatios,
} from "@trading-model/model-runtime/replay-metrics";
import type {
	Fitness,
	PositiveInt,
	Ratio,
} from "@trading-model/primitives/primitives";
import { CorrelationId, Price } from "@trading-model/primitives/primitives";
import { runWithCorrelationId } from "@trading-model/runtime-http/correlation-id";
import { ModelPublisher } from "../../../../src/adapters/outbound/model-publisher";
import { ModelArtifactService } from "../../../../src/application/model-artifact-service";
import {
	MODEL_ADMISSION_FAILED_TOTAL,
	MODEL_CALMAR,
	MODEL_HOLD_GAP,
	MODEL_SORTINO,
	MODEL_TRADES,
} from "../../../../src/config/metrics";
import { NETWORK_INPUT_LAYOUT } from "../../../../src/domain/agent/agent-state";
import { evalPhase } from "../../../../src/domain/genetic-algorithm/evaluation-phase";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import {
	makeTradingAgentBackend,
	SIMULATOR_PARAMS,
} from "../../../../src/domain/genetic-algorithm/rl-backend";
import type { DeepReadonly } from "../../../../src/domain/genetic-algorithm/shared-types";
import { buildSummary } from "../../../../src/domain/genome-summary-builder";
import { MarketDataBuffer } from "../../../../src/domain/market-data-buffer";
import {
	assessAdmission,
	MIN_ADMISSION_TEST_BARS,
} from "../../../../src/domain/model-admission";
import { buildModelManifest } from "../../../../src/domain/model-artifact";
import { makeCandle } from "../../../fixtures/market-data.fixture";

/** cumulative PnL: 3, -2, 0, -4, 6 -> drawdown 7 (peak 3, trough -4). */
const EPISODES = [3, -5, 2, -4, 10];
/** Per bar: Sharpe 0.335, Sortino 0.8, Calmar 0.4 (mean 0.4, drawdown 1, in cash). */
const CURVE = new EpisodeScores([1, -0.5, 2, 0.5, -1]);

const makeGenome = () =>
	createDefaultGenome("g-1", 4 as PositiveInt) as DeepReadonly<LamarckGenome>;

const metaOf = (scores: number[]) => ({
	efficiencyScore: 1 as Ratio,
	rawScores: new EpisodeScores(scores),
});

function summaryOf(scores?: number[]) {
	return buildSummary(makeGenome(), 1.5 as never, scores && metaOf(scores));
}

function manifestOf(extra: object = {}) {
	return buildModelManifest(
		{
			symbol: "BTCUSDT",
			instanceId: "trader-trainer-1",
			bestGenome: makeGenome() as never,
			weights: new Float32Array([1]),
			features: { dim: 1, fields: ["close"] },
			normalization: {},
			summary: summaryOf(EPISODES),
			...extra,
		},
		{ version: "v", createdAt: new Date(0), sha256: "0".repeat(64) }
	);
}

const STORED = {
	version: "20261029T101530Z-0123456789ab",
	sha256: "ab".repeat(32),
	admissible: false,
};

async function publishedMessage(scores?: number[], stored = STORED) {
	const posted: { payload: Record<string, unknown>; metadata: any }[] = [];
	const publisher = new ModelPublisher({
		publish: (_topic, payload, metadata) => {
			posted.push({ payload: payload as Record<string, unknown>, metadata });
			return Promise.resolve();
		},
	});
	await publisher.publish("BTCUSDT" as never, summaryOf(scores), stored);
	return posted[0];
}

describe("input layout of a trained model", () => {
	it("names every network input, market features then agent state", () => {
		expect(NETWORK_INPUT_LAYOUT.fields).toHaveLength(NETWORK_INPUT_LAYOUT.dim);
		// The manifest lists the inputs: no order book, trade or ticker input exists (ADR-0083).
		expect(FEATURE_LAYOUT.fields.join()).not.toMatch(/book|trade|ticker/i);
		expect(NETWORK_INPUT_LAYOUT.fields.at(-1)).toBe("AgentExposure");
		expect(createDefaultGenome("g", 0 as never).network.inputDim).toBe(
			NETWORK_INPUT_LAYOUT.dim
		);
	});
});

describe("metrics of a trained model", () => {
	it("training.model.published carries the drawdown of the episodes, none without episodes", async () => {
		expect((await publishedMessage(EPISODES)).payload.maxDrawdown).toBe(7);
		expect((await publishedMessage()).payload.maxDrawdown).toBe(0);
	});

	it("annualises the Sharpe of the bar curve with the bars per year", () => {
		const meta = { ...metaOf([2]), pnlCurve: CURVE };
		const sharpe = (barsPerYear?: number) =>
			buildSummary(makeGenome(), 1 as never, { ...meta, barsPerYear } as never)
				.sharpe;

		expect(sharpe()).toBeCloseTo(CURVE.sharpe());
		expect(sharpe(8766)).toBeCloseTo(CURVE.sharpe() * Math.sqrt(8766));
	});

	it("the summary and the manifest metrics are the measured ones", () => {
		const summary = summaryOf(EPISODES);
		expect(summary).not.toHaveProperty("complexityPenalty");
		expect(summary).not.toHaveProperty("negFlops");
		expect(manifestOf().metrics).toEqual({
			metricsVersion: 7,
			generation: 4,
			fitness: 1.5 as Fitness,
			sharpe: expect.any(Number),
			avgPnl: 1.2,
			maxDrawdown: 7,
			evaluatedOn: "validation",
		});
	});
});

describe("training.model.published identity of the artifact", () => {
	it("carries the stored version, sha256 and admission verdict, refused when no group exists so the trainer retries it", async () => {
		const message = await publishedMessage();
		expect(message.payload).toMatchObject(STORED);
		expect(message.payload).not.toHaveProperty("role");
		expect(message.metadata.requireSubscriber).toBe(true);
	});

	it("an analyst carries role analyst in the event and the manifest, with its class bounds (ADR-0076 §7)", async () => {
		const stored = { ...STORED, role: "analyst" as const };
		expect((await publishedMessage(EPISODES, stored)).payload.role).toBe(
			"analyst"
		);
		const analyst = { classes: 3, horizon: 2, bounds: [-0.01, 0.01] };
		const manifest = manifestOf({
			role: "analyst",
			bestGenome: { ...makeGenome(), analyst },
		});
		expect(manifest).toMatchObject({ role: "analyst", genome: { analyst } });
		expect(manifestOf()).not.toHaveProperty("role");
	});

	it("carries the caller's correlation id, or draws one outside a request", async () => {
		const id = "550e8400-e29b-41d4-a716-446655440000";
		const inRequest = await runWithCorrelationId(CorrelationId.of(id), () =>
			publishedMessage()
		);

		expect(inRequest.metadata.correlationId).toBe(id);
		expect((await publishedMessage()).metadata.correlationId).not.toBe(id);
	});
});

describe("admission of a model (ADR-0069)", () => {
	const holdPnl = (market: { price: Price }[]) =>
		holdReferencePnl(
			{ ...SIMULATOR_PARAMS, initialPrice: market[0].price } as never,
			{ BTCUSDT: market.map((bar) => Number(bar.price)) }
		).reduce((sum, change) => sum + change, 0);
	// Straight line from the first to the last price over `count` bars.
	const bars = (prices: number[], count = MIN_ADMISSION_TEST_BARS) => {
		const [first, last] = [prices[0], prices[prices.length - 1]];
		return Array.from({ length: count }, (_, i) => ({
			price: Price.of(first + ((last - first) * i) / (count - 1)),
			features: [] as never,
		}));
	};
	const testMeta = (barsPerYear: number) =>
		({ evaluatedOn: "test", pnlCurve: CURVE, barsPerYear, trades: 1 }) as never;

	const storeVerdict = async (
		meta: object,
		prices: number[],
		symbol: string
	) => {
		const market = bars(prices);
		const save = jest.fn<(...args: any[]) => any>(async () => ({
			version: "v1",
			sha256: "x",
			createdAt: new Date().toISOString(),
		}));
		const service = new ModelArtifactService(
			{
				snapshotNormalization: () => ({}),
				signalKeys: [],
				marketGroups: [],
			} as never,
			{
				models: { latest: async () => undefined, count: async () => 0, save },
				instanceId: "i",
				dailyCosts: () => undefined,
			} as never
		);
		await service.store(
			{
				symbol,
				bestGenome: { rl: { horizon: {} }, trainedWeights: [1] },
				bestFitnessMeta: meta,
			} as never,
			[{ test: market }] as never,
			{} as never
		);
		return { market, admission: save.mock.calls[0][0].admission };
	};
	const value = async (gauge: typeof MODEL_CALMAR, symbol: string) =>
		(await gauge.get()).values.find((v) => v.labels.symbol === symbol)?.value;
	const failedOf = async () =>
		(await MODEL_ADMISSION_FAILED_TOTAL.get()).values.map(
			(v) => v.labels.criterion
		);

	it("storing a rejected model exports its test ratios, trades, hold gap and failed criteria", async () => {
		MODEL_ADMISSION_FAILED_TOTAL.reset();
		const { market, admission } = await storeVerdict(
			testMeta(100),
			[1, 2, 3, 4],
			"BTCUSDT"
		);

		expect(admission.admissible).toBe(false);
		expect(await value(MODEL_SORTINO, "BTCUSDT")).toBe(
			admission.criteria.sortino
		);
		expect(await value(MODEL_CALMAR, "BTCUSDT")).toBe(
			admission.criteria.calmar
		);
		expect(await value(MODEL_TRADES, "BTCUSDT")).toBe(1);
		expect(await value(MODEL_HOLD_GAP, "BTCUSDT")).toBeCloseTo(
			CURVE.total() - holdPnl(market)
		);
		expect(await failedOf()).toEqual(admission.failed);
		expect(admission.failed).toContain("buyAndHold");
		expect(admission.failed).not.toContain("trades");
	});

	it("counts the trades criterion and exports no trades value when the run counted none", async () => {
		MODEL_TRADES.reset();
		MODEL_ADMISSION_FAILED_TOTAL.reset();
		await storeVerdict(
			{ ...(testMeta(100) as object), trades: undefined },
			[5, 4, 3, 2],
			"ETHUSDT"
		);
		expect(await value(MODEL_TRADES, "ETHUSDT")).toBeUndefined();
		expect(await failedOf()).toEqual(["trades"]);
	});

	it.each([
		["above every threshold and buy and hold", 100, [5, 4, 3, 2], true],
		["below the Sharpe threshold", 1, [5, 4, 3, 2], false],
		["below buy and hold on the same bars", 100, [1, 2, 3, 4], false],
	])("%s: admissible %s", (_case, perYear, prices, admissible) => {
		const admission = assessAdmission(testMeta(perYear), bars(prices), 1);
		expect(admission?.admissible).toBe(admissible);
		expect(admission?.evaluatedOn).toBe("test");
		expect(admission?.criteria.sharpe).toBeCloseTo(
			CURVE.sharpe() * Math.sqrt(perYear)
		);
		expect(admission?.criteria.calmar).toBeCloseTo(CURVE.calmar() * perYear);
		expect(admission?.thresholds).toEqual({
			minSharpe: 1,
			minSortino: 1.5,
			minCalmar: 2,
			maxDrawdown: 0.05,
		});
	});

	it.each([
		[49, true],
		[51, false],
	])(
		"test drawdown of %s on 1000 cash: admissible %s (5 % cap)",
		(scale, ok) => {
			const curve = new EpisodeScores(CURVE.values.map((v) => v * scale));
			const meta = {
				evaluatedOn: "test",
				pnlCurve: curve,
				barsPerYear: 100,
				trades: 1,
			};
			expect(
				assessAdmission(meta as never, bars([5, 4, 3, 2]), 1)?.admissible
			).toBe(ok);
		}
	);

	it("raises the Sharpe threshold with the attempt rank", () => {
		const meta = testMeta(100);
		const first = assessAdmission(meta, bars([5, 4, 3, 2]), 1);
		const late = assessAdmission(meta, bars([5, 4, 3, 2]), 1e30);
		expect(first?.admissible).toBe(true);
		expect(first?.thresholds.minSharpe).toBe(1);
		expect(late?.criteria).toEqual(first?.criteria);
		expect(late?.thresholds.minSharpe).toBeGreaterThan(
			first?.criteria.sharpe as number
		);
		expect(late?.admissible).toBe(false);
		// Unknown rank (store unreadable): refused, not a zero penalty.
		expect(assessAdmission(meta, bars([5, 4, 3, 2]), undefined)).toMatchObject({
			admissible: false,
			criteria: first?.criteria,
		});
	});

	it.each([
		["a falling benchmark", [5, 4, 3, 2], true],
		["a rising benchmark", [1, 2, 3, 4], false],
	])(
		"an allocator is held to its own benchmark, not the market bars: %s",
		(_case, prices, ok) => {
			const meta = { ...(testMeta(100) as object), benchmark: bars(prices) };
			expect(
				assessAdmission(meta as never, bars([1, 2, 3, 4]), 1)?.admissible
			).toBe(ok);
		}
	);

	it.each([0, undefined])("is never admissible when trades is %s", (trades) => {
		const meta = { ...(testMeta(100) as object), trades } as never;
		expect(assessAdmission(meta, bars([5, 4, 3, 2]), 1)?.admissible).toBe(
			false
		);
	});

	it("gives no verdict on validation metrics, which the selection read", () => {
		const meta = { ...(testMeta(100) as object), evaluatedOn: "validation" };
		expect(assessAdmission(meta as never, bars([5, 4]), 1)).toBeUndefined();
	});

	// 525 600: one-minute bars need 30 days of them; 252: daily bars a year, not 1440.
	it.each([
		[8766, MIN_ADMISSION_TEST_BARS - 1, MIN_ADMISSION_TEST_BARS],
		[525_600, 30 * 1440 - 1, 30 * 1440],
		[252, 251, 252],
	])(
		"gives a verdict at %i bars a year from enough test bars (%i: none, %i: one)",
		(perYear, tooFew, enough) => {
			const prices = [5, 4, 3, 2];
			expect(
				assessAdmission(testMeta(perYear), bars(prices, tooFew), 1)
			).toBeUndefined();
			expect(
				assessAdmission(testMeta(perYear), bars(prices, enough), 2)?.attempt
			).toBe(2);
		}
	);

	it("the manifest carries the verdict, the replay window and the simulator", () => {
		const admission = assessAdmission(testMeta(100), bars([5, 4, 3]), 1);
		const window = { from: 0, testFrom: 600, to: 720 };
		const manifest = manifestOf({ admission, window });
		expect(manifest.admission).toEqual(admission);
		expect(manifest.replay).toEqual({
			...window,
			intervalMs: 60_000,
			evalEpsilon: 0.05,
			simulator: SIMULATOR_PARAMS,
		});
	});
});

describe("replay of a published model (ADR-0079 §3)", () => {
	const candles = Array.from({ length: 300 }, (_, idx) => {
		const price = 100 + 10 * Math.sin(idx / 7) + idx / 10;
		return makeCandle({
			symbol: "BTCUSDT" as never,
			timestamp: (1_700_000_000_000 + idx * 60_000) as never,
			closeTimestamp: (1_700_000_000_000 + idx * 60_000 + 59_999) as never,
			open: Price.of(price - 0.5),
			high: Price.of(price + 1),
			low: Price.of(price - 1),
			close: Price.of(price),
			volume: (1000 + 50 * Math.cos(idx)) as never,
		});
	});

	it.each([false, true])(
		"gives the ratios of the trainer's code at epsilon 0 on the same bars (event-driven %s)",
		(eventDriven) => {
			const buffer = new MarketDataBuffer();
			for (const candle of candles) {
				buffer.addCandle("BTCUSDT" as never, candle);
			}
			const test = buffer.getAllWindows("BTCUSDT" as never)![0].test!;
			const genome = createDefaultGenome("g-1", 1 as PositiveInt, eventDriven);
			// Weights the greedy policy trades with on these bars.
			const weights = makeTradingAgentBackend(genome as never)
				.getWeights()
				.map((_, idx) => Math.sin(idx) * 2);
			const play = (trainedWeights: typeof weights) =>
				evalPhase({
					genome: { ...genome, trainedWeights } as never,
					validationData: test,
					greedy: true,
					backendFactory: (g) => makeTradingAgentBackend(g),
				});
			const trainer = play(weights);
			// Executed trades of the real backend: all-zero weights only sell nothing.
			expect(trainer.trades).toBeGreaterThan(0);
			expect(play(weights.map(() => 0)).trades).toBe(0);

			const replayed = replayModel({
				genome: JSON.parse(JSON.stringify(genome)),
				weights,
				testFrom: test[0].timestamp!,
				simulator: SIMULATOR_PARAMS,
				candles,
			});

			expect(replayed.sharpe).not.toBe(0);
			expect(replayed).toMatchObject(
				segmentRatios(
					new EpisodeScores(trainer.pnlCurve),
					barsPerYear(test) ?? 1,
					test
				)
			);
		}
	);
});
