import { createHash } from "node:crypto";
import { describe, expect, it, jest } from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { deliverToHandler } from "@trading-model/messaging-client/messages.controller";
import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import { MARKET_GROUP_FIELDS } from "@trading-model/model-runtime/features/market-groups";
import { ModelManifest } from "@trading-model/model-runtime/model-manifest";
import { replayModelSliced } from "@trading-model/model-runtime/replay";
import { replaySectorsSliced } from "@trading-model/model-runtime/sector-replay";
import { DAY_MS } from "@trading-model/primitives/time";
import { createMessageHandler } from "../../src/adapters/inbound/evaluation-subscriber";
import { createEvaluateModel } from "../../src/application/evaluate-model";
import {
	MODEL_EVALUATIONS_TOTAL,
	MODEL_REPLAY_SHARPE_GAP,
} from "../../src/config/metrics";
import type { PublishedModel } from "../../src/domain/model-evaluation";

const WEIGHTS = new Float32Array([0.5, -1, 2]);
const BYTES = Buffer.from(WEIGHTS.buffer);
const SHA = createHash("sha256").update(BYTES).digest("hex");
const GENOME = {
	id: "g-1",
	gaControl: {
		population: { size: 10, elitismFraction: 0.1, survivorFraction: 0.5 },
		evaluation: { episodesPerIndividual: 1 },
		selectionType: "tournament",
		fitnessType: "sharpe",
		// Written by release N-1 (+Infinity serialised as null): must still load.
		termination: { rewardThreshold: null },
	},
	network: {
		inputDim: FEATURE_DIM + AGENT_STATE_DIM,
		outputDim: 3,
		hiddenLayers: [{ neurons: 8, activation: "relu" }],
		normalization: "min-max",
	},
	rl: {
		gamma: 0.9,
		learningRate: 0.001,
		discretePolicy: { epsilonStart: 1, epsilonMin: 0.05, epsilonDecay: 0.99 },
		horizon: { frameSkip: 1 },
	},
};
const MANIFEST = {
	symbol: "BTCUSDT",
	version: "20261114T000000Z-abcdef012345",
	weights: {
		file: "weights.f32",
		dtype: "float32-le",
		length: 3,
		sha256: SHA,
	},
	genome: GENOME,
	admission: {
		admissible: true,
		evaluatedOn: "test",
		criteria: { sharpe: 1, sortino: 1, calmar: 1, buyAndHoldSharpe: 0 },
		thresholds: { minSharpe: 0, minSortino: 0, minCalmar: 0 },
	},
} as ModelManifest;
/** Two one-minute candles, the second one the test segment. */
const WINDOW = {
	from: 0,
	testFrom: 60_000,
	to: 119_999,
	intervalMs: 60_000,
	evalEpsilon: 0.05,
	simulator: {
		initialCash: 1000,
		feeRate: 0.001,
		executionCostRate: 0.0005,
		tradeFraction: 0.1,
		observePosition: true,
	},
};

const mockRatios = { sharpe: 3, sortino: 4, calmar: 5, buyAndHoldSharpe: 1 };
jest.mock("@trading-model/model-runtime/replay", () => ({
	replayModelSliced: jest.fn(function* () {
		yield;
		return mockRatios;
	}),
}));
jest.mock("@trading-model/model-runtime/sector-replay", () => ({
	replaySectorsSliced: jest.fn(function* () {
		yield;
		return mockRatios;
	}),
}));
const EVENT = { symbol: "BTCUSDT", version: MANIFEST.version, sha256: SHA };
/** The manifest, with the replay window and `over`. */
const windowed = (over: object = {}) =>
	({ ...MANIFEST, replay: WINDOW, ...over }) as ModelManifest;
const withInputs = (inputDim: number) => ({
	...GENOME,
	network: { ...GENOME.network, inputDim },
});
const SIGNAL_GENOME = withInputs(FEATURE_DIM + AGENT_STATE_DIM + 3);
/** A sector analyst observes no position: its inputs are the features (ADR-0076). */
const ANALYST = {
	...MANIFEST,
	genome: withInputs(FEATURE_DIM),
} as ModelManifest;
const KEY = "BTC:social:pageviews";
const NORMS = { [KEY]: { mean: 1, std: 2 } };
const SOURCE = { assetId: "BTC", from: -5 };
/** A model trained on one signal metric (ADR-0081 §5). */
const SIGNAL_MODEL = {
	genome: SIGNAL_GENOME,
	features: {
		dim: FEATURE_DIM + AGENT_STATE_DIM + 3,
		fields: ["SignalValue", "SignalAge", "SignalConfidence"].map(
			(part) => `${part}:${KEY}`
		),
		signals: SOURCE,
	},
	normalization: { signals: NORMS },
};
const SIGNALS = [{ id: "s-1" }];
const SERIES = { keys: [KEY], norms: NORMS, signals: SIGNALS };
const INCOMPLETE = expect.stringMatching(/^inputs-incomplete: /);
/** One-minute candle, or `ms` long. */
const candle = (index: number, ms = 60_000) =>
	({
		timestamp: index * ms,
		closeTimestamp: (index + 1) * ms - 1,
	}) as CandleData;

type Deps = Parameters<typeof createEvaluateModel>[0];
const RECORDS = { books: [], trades: [] };

describe("evaluate a published model", () => {
	const twoBars = async () => [candle(0), candle(1)];
	const reader = () => jest.fn<Deps["scraper"]["candles"]>(twoBars);
	const loadWindow = jest.fn<Deps["signals"]["loadWindow"]>(
		async () => SIGNALS as never
	);
	const evaluator = ({
		manifest = async () => MANIFEST,
		bytes = BYTES,
		candles = twoBars,
	}: {
		manifest?: Deps["trainer"]["manifest"];
		bytes?: Buffer;
		candles?: Deps["scraper"]["candles"];
	} = {}) =>
		createEvaluateModel({
			scraper: { candles, marketRecords: async () => RECORDS },
			signals: { loadWindow },
			trainer: { manifest, weights: async () => ({ bytes }) },
		});
	/** An in-memory run of `symbol`: its record. */
	const run = async (
		manifest: Deps["trainer"]["manifest"],
		candles: Deps["scraper"]["candles"] = twoBars,
		symbol = "BTCUSDT"
	) => evaluator({ manifest, candles })({ ...EVENT, symbol } as PublishedModel);

	/** The manifests of a composition: `levels` by symbol, windowed, any other symbol `analyst`. */
	const composition =
		(
			levels: Record<string, object>,
			analyst = ANALYST
		): Deps["trainer"]["manifest"] =>
		async (symbol, version) =>
			levels[symbol]
				? windowed({ symbol, version, ...levels[symbol] })
				: analyst;
	const SECTOR = {
		role: "sector",
		components: [{ symbol: "BTCUSDT", version: MANIFEST.version }],
	};

	it.each([
		["sector-tech", { "sector-tech": SECTOR }],
		[
			"allocator.default",
			{
				"allocator.default": {
					role: "allocator",
					components: [{ symbol: "sector-tech", version: MANIFEST.version }],
				},
				"sector-tech": SECTOR,
			},
		],
	])(
		"replays %s over its analysts, and records its ratios (ADR-0076)",
		async (symbol, levels) => {
			const read = reader();
			expect(await run(composition(levels), read, symbol)).toMatchObject({
				symbol,
				replay: "done",
			});
			expect(read.mock.calls.map(([asset]) => asset)).toEqual(["BTCUSDT"]);
		}
	);

	it("reads the candles of <symbol> for an analyst.<symbol> component, never replays an analyst alone (ADR-0076 §7)", async () => {
		const read = reader();
		const sector = {
			"sector-tech": {
				role: "sector",
				components: [{ symbol: "analyst.BTCUSDT", version: MANIFEST.version }],
			},
		};
		const analyst = { ...ANALYST, symbol: "analyst.BTCUSDT" } as ModelManifest;
		expect(
			await run(composition(sector, analyst), read, "sector-tech")
		).toMatchObject({ replay: "done" });
		expect(read.mock.calls.map(([asset]) => asset)).toEqual(["BTCUSDT"]);
		expect(await run(async () => windowed({ role: "analyst" }))).toMatchObject({
			replay: "failed",
			reason: "analyst-alone",
		});
	});

	it("never replays a shared encoder alone: no candles read, recorded as encoder-alone (ADR-0076 §7)", async () => {
		const read = reader();
		expect(
			await run(
				async () => windowed({ role: "encoder", symbol: "encoder.candle" }),
				read,
				"encoder.candle"
			)
		).toMatchObject({ replay: "failed", reason: "encoder-alone" });
		expect(read).not.toHaveBeenCalled();
	});

	it("replays a sector over an analyst with its own signals and market groups, and fails one whose inputs nothing describes (ADR-0081 §5, ADR-0099)", async () => {
		const sector = (analyst: object) =>
			run(
				composition({ "sector-tech": SECTOR }, {
					...MANIFEST,
					...analyst,
				} as ModelManifest),
				twoBars,
				"sector-tech"
			);
		expect(
			await sector({ ...SIGNAL_MODEL, genome: withInputs(FEATURE_DIM + 3) })
		).toMatchObject({ replay: "done" });
		expect(loadWindow).toHaveBeenLastCalledWith("BTC", -5, 119_999);
		expect(
			jest.mocked(replaySectorsSliced).mock.lastCall?.[0].sectors[0].assets[0]
		).toMatchObject({ signals: SERIES, records: undefined });
		const grouped = {
			...SIGNAL_MODEL,
			features: {
				...SIGNAL_MODEL.features,
				fields: [...SIGNAL_MODEL.features.fields, ...MARKET_GROUP_FIELDS],
			},
		};
		const inputDim = FEATURE_DIM + 3 + MARKET_GROUP_FIELDS.length;
		expect(
			await sector({ ...grouped, genome: withInputs(inputDim) })
		).toMatchObject({ replay: "done" });
		expect(
			jest.mocked(replaySectorsSliced).mock.lastCall?.[0].sectors[0].assets[0]
		).toMatchObject({ signals: SERIES, records: RECORDS });
		expect(await sector({ genome: SIGNAL_GENOME })).toMatchObject({
			reason: INCOMPLETE,
		});
		// The staging refusal (issue #5187): groups in the network, not in the fields.
		expect(
			await sector({ ...SIGNAL_MODEL, genome: withInputs(inputDim) })
		).toMatchObject({
			reason: `inputs-incomplete: ${inputDim} inputs, 21 described`,
		});
	});

	it.each([
		["sector", []],
		["allocator", []],
		["allocator", [{ version: MANIFEST.version }]],
	])(
		"fails a %s whose components cannot be read: %j",
		async (role, components) => {
			expect(
				await run(async () => windowed({ role, components }))
			).toMatchObject({ replay: "failed", reason: "no-components" });
		}
	);

	it("hands the bus abort signal to the candles", async () => {
		const read = reader();
		const evaluate = evaluator({
			manifest: async () => windowed(),
			candles: read,
		});
		const bus = new AbortController();
		await evaluate(EVENT as PublishedModel, bus.signal);
		bus.abort();

		expect(read).toHaveBeenCalledTimes(1);
		expect(read.mock.calls[0][4]?.aborted).toBe(true);
	});

	it("fails at the global budget", async () => {
		const timeout = jest
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(AbortSignal.abort(new Error("budget")));
		const evaluate = evaluator({ manifest: async () => windowed() });

		await expect(evaluate(EVENT as PublishedModel)).rejects.toThrow("budget");
		expect(timeout).toHaveBeenCalledWith(75_000);
		timeout.mockRestore();
	});

	const BASE = { ...MANIFEST, features: { dim: 19, fields: ["Bias"] } };
	it.each([
		["from before the signal inputs (ADR-0081)", BASE, true],
		[
			"from after the signal inputs (ADR-0081)",
			{
				...BASE,
				features: {
					dim: 22,
					fields: ["Bias", "SignalValue:BTC:social:pageviews"],
				},
				normalization: {
					signals: { "BTC:social:pageviews": { mean: 1, std: 2 } },
				},
			},
			true,
		],
		[
			"with trunk components",
			{
				...BASE,
				components: [
					{ role: "trunk", id: "trunk:ab", version: "ab", sha256: "ab" },
				],
			},
			true,
		],
		[
			"of a daily asset",
			windowed({ symbol: "AAPL", replay: { ...WINDOW, intervalMs: DAY_MS } }),
			true,
		],
		[
			"whose genome cannot be replayed",
			{ ...MANIFEST, genome: { ...GENOME, network: {} } },
			false,
		],
	])("reads a manifest %s: %s", (_name, manifest, valid) => {
		expect(ModelManifest.safeParse(manifest).success).toBe(valid);
	});

	it("evaluates a redelivered message once (bus messageId, ADR-0073)", async () => {
		const manifest = jest.fn(async () => MANIFEST);
		const handle = createMessageHandler(evaluator({ manifest }));
		const message = {
			metadata: { topic: "training.model.published", messageId: "m-1" },
			payload: {
				...EVENT,
				...{ generation: 0, fitness: 0, sharpe: 0, avgPnl: 0, maxDrawdown: 0 },
				evaluatedOn: "test",
				agentId: "a",
				gaControl: {
					...{ populationSize: 1, elitismFraction: 0, survivorFraction: 1 },
					episodesPerIndividual: 1,
					selectionType: "tournament",
					fitnessType: "sharpe",
				},
				network: GENOME.network,
				rl: {
					gamma: 1,
					learningRate: 0,
					epsilonStart: 0,
					epsilonMin: 0,
					epsilonDecay: 1,
				},
			},
		};
		expect(await deliverToHandler(message, handle)).toBe(true);
		expect(await deliverToHandler(message, handle)).toBe(true);
		expect(manifest).toHaveBeenCalledTimes(1);
	});

	it.each([
		[MANIFEST.admission, true],
		[undefined, false],
	])(
		"copies the admission verdict; a manifest without window is not replayed",
		async (admission, admissible) => {
			expect(await run(async () => ({ ...MANIFEST, admission }))).toMatchObject(
				{ admissible, replay: "failed", reason: "no-window" }
			);
		}
	);

	describe("replay on the manifest window (ADR-0079)", () => {
		const record = (
			candles: Deps["scraper"]["candles"],
			replay: object = WINDOW,
			genome: object = GENOME
		) => run(async () => windowed({ genome, replay }), candles);

		it("replays on the candles from `from` to `to`, never later, and records the ratios and the gap", async () => {
			const read = jest.fn(async (..._args: unknown[]) =>
				[0, 1, 2].map((i) => candle(i))
			);
			expect(await record(read)).toMatchObject({
				replay: "done",
				metrics: { policy: "greedy", sharpe: 3, sortino: 4 },
			});
			expect(read).toHaveBeenCalledWith(
				"BTCUSDT",
				0,
				119_999,
				60_000,
				expect.any(AbortSignal)
			);
			expect(jest.mocked(replayModelSliced).mock.lastCall?.[0]).toMatchObject({
				candles: [candle(0), candle(1)],
				testFrom: 60_000,
				weights: WEIGHTS,
			});
			expect((await MODEL_REPLAY_SHARPE_GAP.get()).values).toContainEqual(
				expect.objectContaining({ labels: { symbol: "BTCUSDT" }, value: 2 })
			);
		});

		it("cedes the event loop during the replay", async () => {
			const slices = function* () {
				yield;
				yield;
				return mockRatios;
			};
			jest.mocked(replayModelSliced).mockImplementationOnce(slices as never);
			let turns = 0;
			let running = true;
			const probe = () => {
				turns++;
				if (running) {
					setImmediate(probe);
				}
			};
			probe();
			await record(async () => [candle(0), candle(1)]);
			running = false;
			expect(turns).toBeGreaterThan(2);
		});

		it("records why a replay failed: missing candles, replay error, signal inputs", async () => {
			const failed = (reason: unknown) => ({ replay: "failed", reason });
			expect(await record(async () => [candle(1)])).toMatchObject(
				failed("missing-candles")
			);
			jest.mocked(replayModelSliced).mockImplementationOnce(() => {
				throw new Error("Expected input size 19, got 22");
			});
			expect(await record(twoBars)).toMatchObject(
				failed("replay-error: Expected input size 19, got 22")
			);
			for (const genome of [SIGNAL_GENOME, withInputs(FEATURE_DIM)]) {
				expect(await record(twoBars, WINDOW, genome)).toMatchObject(
					failed(INCOMPLETE)
				);
			}
		});

		it("replays a model with market groups on their records, and still refuses signal inputs", async () => {
			const groups = {
				...GENOME,
				network: {
					...GENOME.network,
					inputDim: FEATURE_DIM + AGENT_STATE_DIM + MARKET_GROUP_FIELDS.length,
				},
			};
			const manifest = async () =>
				windowed({ genome: groups, features: { fields: MARKET_GROUP_FIELDS } });
			expect(await run(manifest, twoBars)).toMatchObject({ replay: "done" });
			expect(jest.mocked(replayModelSliced).mock.lastCall?.[0]).toMatchObject({
				records: RECORDS,
			});
			// Same dimension without the fields in the manifest: signal inputs.
			expect(await record(twoBars, WINDOW, groups)).toMatchObject({
				replay: "failed",
				reason: INCOMPLETE,
			});
		});

		it("replays a model on its signals, read as the trainer did, and refuses an incomplete manifest (ADR-0081 §5)", async () => {
			const replay = (over: object = {}) =>
				run(async () => windowed({ ...SIGNAL_MODEL, ...over }));
			expect(await replay()).toMatchObject({ replay: "done" });
			expect(loadWindow).toHaveBeenLastCalledWith("BTC", -5, 119_999);
			expect(jest.mocked(replayModelSliced).mock.lastCall?.[0]).toMatchObject({
				signals: SERIES,
			});
			expect(await replay({ normalization: {} })).toMatchObject({
				reason: `signals-incomplete: no normalization of ${KEY}`,
			});
			const features = { ...SIGNAL_MODEL.features, signals: undefined };
			expect(await replay({ features })).toMatchObject({
				reason: "signals-incomplete: no signal source",
			});
		});

		it("replays a daily model on the daily bars of its interval, and refuses an unknown interval with its reason", async () => {
			const read = jest.fn(async (..._args: unknown[]) =>
				[0, 1].map((i) => candle(i, DAY_MS))
			);
			const daily = { ...WINDOW, to: 2 * DAY_MS - 1, intervalMs: DAY_MS };
			expect(await record(read, daily)).toMatchObject({ replay: "done" });
			expect(read).toHaveBeenCalledWith(
				"BTCUSDT",
				0,
				2 * DAY_MS - 1,
				DAY_MS,
				expect.any(AbortSignal)
			);
			expect(
				await record(read, { ...WINDOW, intervalMs: 3_600_000 })
			).toMatchObject({
				replay: "failed",
				reason: "unsupported-interval: 3600000 ms",
			});
		});

		it("counts each evaluation once, by outcome without its free text", async () => {
			MODEL_EVALUATIONS_TOTAL.reset();
			await record(twoBars);
			await record(twoBars, { ...WINDOW, intervalMs: 3_600_000 });
			expect((await MODEL_EVALUATIONS_TOTAL.get()).values).toEqual([
				{ labels: { outcome: "done" }, value: 1 },
				{ labels: { outcome: "unsupported-interval" }, value: 1 },
			]);
		});

		it("fails on a read error, then `done` on the redelivery", async () => {
			const evaluate = evaluator({
				manifest: async () => windowed(),
				candles: jest
					.fn(twoBars)
					.mockRejectedValueOnce(new Error("scraper down")),
			});
			await expect(evaluate(EVENT)).rejects.toThrow("scraper down");
			expect(await evaluate(EVENT)).toMatchObject({ replay: "done" });
		});
	});

	it("refuses weights whose sha256 differs from the manifest", async () => {
		const tampered = Buffer.from(new Float32Array([9, 9, 9]).buffer);
		await expect(evaluator({ bytes: tampered })(EVENT)).rejects.toThrow(
			/refused/
		);
		await expect(
			evaluator()({ ...EVENT, sha256: "0".repeat(64) })
		).rejects.toThrow(/refused/);
	});
});
