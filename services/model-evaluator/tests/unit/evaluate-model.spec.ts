import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import { DAY_MS } from "@trading-model/model-runtime/features/feature-builder";
import { ModelManifest } from "@trading-model/model-runtime/model-manifest";
import { replayModel } from "@trading-model/model-runtime/replay";
import { FileEvaluationStore } from "../../src/adapters/outbound/file-evaluation-store";
import { createEvaluateModel } from "../../src/application/evaluate-model";
import { MODEL_REPLAY_SHARPE_GAP } from "../../src/config/metrics";
import type {
	EvaluationRecord,
	PublishedModel,
} from "../../src/domain/model-evaluation";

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
		inputDim: 4,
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
	replayModel: jest.fn(() => mockRatios),
}));
jest.mock("@trading-model/model-runtime/sector-replay", () => ({
	replaySectors: jest.fn(() => mockRatios),
}));
const EVENT = { symbol: "BTCUSDT", version: MANIFEST.version, sha256: SHA };
/** The manifest, with the replay window and `over`. */
const windowed = (over: object = {}) =>
	({ ...MANIFEST, replay: WINDOW, ...over }) as ModelManifest;
const SIGNAL_GENOME = {
	...GENOME,
	network: {
		...GENOME.network,
		inputDim: FEATURE_DIM + AGENT_STATE_DIM + 3,
	},
};
/** One-minute candle, or `ms` long. */
const candle = (index: number, ms = 60_000) =>
	({
		timestamp: index * ms,
		closeTimestamp: (index + 1) * ms - 1,
	}) as CandleData;

type Deps = Parameters<typeof createEvaluateModel>[0];

describe("evaluate a published model", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "evaluations-"));
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	const twoBars = async () => [candle(0), candle(1)];
	const reader = () => jest.fn<Deps["scraper"]["candles"]>(twoBars);
	const evaluator = ({
		manifest = async () => MANIFEST,
		bytes = BYTES,
		candles = twoBars,
		store = new FileEvaluationStore(dir),
	}: {
		manifest?: Deps["trainer"]["manifest"];
		bytes?: Buffer;
		candles?: Deps["scraper"]["candles"];
		store?: Deps["store"];
	} = {}) =>
		createEvaluateModel({
			store,
			scraper: { candles },
			trainer: { manifest, weights: async () => ({ bytes }) },
		});
	/** An in-memory run of `symbol`: its record. */
	const run = async (
		manifest: Deps["trainer"]["manifest"],
		candles: Deps["scraper"]["candles"] = twoBars,
		symbol = "BTCUSDT"
	) => {
		const records: EvaluationRecord[] = [];
		await evaluator({
			manifest,
			candles,
			store: {
				has: async () => false,
				create: async (record) => records.push(record) > 0,
			},
		})({ ...EVENT, symbol } as PublishedModel);
		return records[0];
	};

	/** The manifests of a composition: `levels` by symbol, windowed, any other symbol `analyst`. */
	const composition =
		(
			levels: Record<string, object>,
			analyst = MANIFEST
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
		const analyst = { ...MANIFEST, symbol: "analyst.BTCUSDT" } as ModelManifest;
		expect(
			await run(composition(sector, analyst), read, "sector-tech")
		).toMatchObject({ replay: "done" });
		expect(read.mock.calls.map(([asset]) => asset)).toEqual(["BTCUSDT"]);
		expect(await run(async () => windowed({ role: "analyst" }))).toMatchObject({
			replay: "failed",
			reason: "analyst-alone",
		});
	});

	it("fails a sector whose analyst reads signal inputs", async () => {
		const analyst = { ...MANIFEST, genome: SIGNAL_GENOME } as ModelManifest;
		expect(
			await run(
				composition({ "sector-tech": SECTOR }, analyst),
				twoBars,
				"sector-tech"
			)
		).toMatchObject({ replay: "failed", reason: "signals-unsupported" });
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

	it("fails at the global budget, recording nothing", async () => {
		const timeout = jest
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(AbortSignal.abort(new Error("budget")));
		const store = new FileEvaluationStore(dir);
		const create = jest.spyOn(store, "create");
		const evaluate = evaluator({ store, manifest: async () => windowed() });

		await expect(evaluate(EVENT as PublishedModel)).rejects.toThrow("budget");
		expect(timeout).toHaveBeenCalledWith(75_000);
		timeout.mockRestore();
		expect(create).not.toHaveBeenCalled();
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

	it("records one evaluation and nothing more for a redelivery", async () => {
		const manifest = jest.fn(async () => MANIFEST);
		const evaluate = evaluator({ manifest });
		expect(await evaluate(EVENT)).toBe("recorded");
		expect(await evaluate(EVENT)).toBe("duplicate");
		expect(manifest).toHaveBeenCalledTimes(1);
		expect(await readdir(join(dir, "BTCUSDT"))).toEqual([
			`${MANIFEST.version}.json`,
		]);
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
			expect(jest.mocked(replayModel).mock.lastCall?.[0]).toMatchObject({
				candles: [candle(0), candle(1)],
				testFrom: 60_000,
				weights: WEIGHTS,
			});
			expect((await MODEL_REPLAY_SHARPE_GAP.get()).values).toContainEqual(
				expect.objectContaining({ labels: { symbol: "BTCUSDT" }, value: 2 })
			);
		});

		it("records why a replay failed: missing candles, replay error, signal inputs", async () => {
			const failed = (reason: string) => ({ replay: "failed", reason });
			expect(await record(async () => [candle(1)])).toMatchObject(
				failed("missing-candles")
			);
			jest.mocked(replayModel).mockImplementationOnce(() => {
				throw new Error("Expected input size 19, got 22");
			});
			expect(await record(twoBars)).toMatchObject(
				failed("replay-error: Expected input size 19, got 22")
			);
			expect(await record(twoBars, WINDOW, SIGNAL_GENOME)).toMatchObject(
				failed("signals-unsupported")
			);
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

		it("records nothing on a read error, then `done` on the redelivery", async () => {
			const evaluate = evaluator({
				manifest: async () => windowed(),
				candles: jest
					.fn(twoBars)
					.mockRejectedValueOnce(new Error("scraper down")),
			});
			await expect(evaluate(EVENT)).rejects.toThrow("scraper down");
			await expect(readdir(dir)).resolves.toEqual([]);
			expect(await evaluate(EVENT)).toBe("recorded");
			expect(
				JSON.parse(
					await readFile(
						join(dir, "BTCUSDT", `${MANIFEST.version}.json`),
						"utf8"
					)
				)
			).toMatchObject({ replay: "done" });
		});
	});

	it("refuses weights whose sha256 differs from the manifest, and records nothing", async () => {
		const tampered = Buffer.from(new Float32Array([9, 9, 9]).buffer);
		await expect(evaluator({ bytes: tampered })(EVENT)).rejects.toThrow(
			/refused/
		);
		await expect(
			evaluator()({ ...EVENT, sha256: "0".repeat(64) })
		).rejects.toThrow(/refused/);
		await expect(readdir(dir)).resolves.toEqual([]);
	});

	it("does not hide a store failure as a missing record", async () => {
		await writeFile(join(dir, "file"), "x");
		const store = new FileEvaluationStore(join(dir, "file"));
		const invalid = new FileEvaluationStore(`${dir}\u0000`);
		await expect(invalid.has("BTCUSDT", "v1")).rejects.toThrow();
		await expect(
			store.create({ symbol: "BTCUSDT" } as never)
		).rejects.toThrow();
	});

	it("publishes no final file when the sync fails", async () => {
		const fsp =
			jest.requireActual<typeof import("node:fs/promises")>("node:fs/promises");
		const write = fsp.writeFile;
		jest.spyOn(fsp, "writeFile").mockImplementationOnce(async (...args) => {
			await write(...args);
			throw new Error("EIO");
		});
		await expect(
			new FileEvaluationStore(dir).create({
				symbol: "BTCUSDT",
				version: "v1",
			} as never)
		).rejects.toThrow("EIO");
		expect(await readdir(join(dir, "BTCUSDT"))).toEqual([]);
		jest.restoreAllMocks();
	});

	it("creates once under concurrency and ignores orphan temporaries", async () => {
		const store = new FileEvaluationStore(dir);
		const record = { symbol: "BTCUSDT", version: "v1" } as never;
		await mkdir(join(dir, "BTCUSDT"));
		await writeFile(join(dir, "BTCUSDT", ".tmp-orphan"), "{");
		expect(await store.has("BTCUSDT", "v1")).toBe(false);
		const results = await Promise.all([
			store.create(record),
			store.create(record),
		]);
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await readdir(join(dir, "BTCUSDT"))).toEqual([
			".tmp-orphan",
			"v1.json",
		]);
	});
});
