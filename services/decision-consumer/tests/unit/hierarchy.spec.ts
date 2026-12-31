import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const warn = jest.fn();
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => ({ warn, error: jest.fn(), info: jest.fn() }),
}));

import type { CandleData } from "@trading-model/contracts/market-data.types";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import {
	createCandleNorms,
	updateCandleNorms,
} from "@trading-model/model-runtime/features/feature-builder";
import {
	MARKET_GROUP_FIELDS,
	MARKET_LOOKBACK_BARS,
	summarizeTradeBar,
} from "@trading-model/model-runtime/features/market-groups";
import { signalFieldNames } from "@trading-model/model-runtime/features/signal-features";
import {
	ActivationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import {
	allocatorInputDim,
	analystView,
	managerInputDim,
	replaySectors,
} from "@trading-model/model-runtime/sector-replay";
import { HighWaterMark } from "../../src/adapters/outbound/high-water-mark";
import { createDecisionTick } from "../../src/application/decide";
import {
	DECISION_INTENTS_TOTAL,
	DECISION_SKIPPED_TOTAL,
	DECISION_TARGET_SHORTFALL_TOTAL,
} from "../../src/config/metrics";

const KEY = "A:social:pageviews";
const T0 = 1_699_999_980_000;
const MINUTE = 60_000;
const BARS = 300;
const BAR = T0 + (BARS - 1) * MINUTE;
const NOW = BAR + MINUTE + 5_000;
const CAPITAL = 1_000;
const WIDTH = 5;
const SYMBOLS = ["A", "B"];
const LIMITS = { maxExposureFraction: 1, maxConcentration: 0.4 };
const SIMULATOR = {
	initialCash: CAPITAL,
	feeRate: 0.001,
	executionCostRate: 0.0005,
	tradeFraction: 0.1,
	observePosition: false,
};

function network(inputDim: number, outputDim: number, seed: number) {
	const hidden = 3;
	const weights = Float32Array.from(
		{ length: inputDim * hidden + hidden + hidden * outputDim + outputDim },
		(_, idx) => Math.sin(idx * 1.3 + seed)
	);
	return {
		weights,
		genome: {
			network: {
				inputDim,
				outputDim,
				hiddenLayers: [{ neurons: hidden, activation: ActivationType.Tanh }],
				normalization: NormalisationType.None,
			},
			rl: { horizon: { frameSkip: 1 } },
		},
	};
}

const candlesOf = (phase: number): CandleData[] =>
	Array.from({ length: BARS }, (_, idx) => {
		const price = 100 + 8 * Math.sin(idx / 5 + phase) + idx / 20;
		return {
			timestamp: T0 + idx * MINUTE,
			closeTimestamp: T0 + idx * MINUTE + MINUTE - 1,
			open: price - 0.3,
			high: price + 0.7,
			low: price - 1,
			close: price,
			volume: 1000 + 300 * Math.cos(idx + phase),
		} as unknown as CandleData;
	});
const CANDLES: Record<string, CandleData[]> = {
	A: candlesOf(0),
	B: candlesOf(1),
};

// A reads classes, B is a vector analyst (#4185): 5 score levels, volatility, liquidity.
const ANALYST_GENES = [
	{ horizon: 2 },
	{ output: "vector" as const, horizon: 3 },
];
const analysts = SYMBOLS.map((symbol, idx) => {
	const net = network(FEATURE_DIM, idx === 0 ? WIDTH : 7, idx);
	return {
		symbol: `analyst.${symbol}`,
		version: `a${idx}`,
		net: { ...net, genome: { ...net.genome, analyst: ANALYST_GENES[idx] } },
	};
});
const signalled = network(
	FEATURE_DIM + signalFieldNames([KEY]).length,
	WIDTH,
	0
);
const SIGNALS = [250, 280, 295].map((at, idx) => ({
	assetId: "A",
	sector: null,
	area: null,
	dimension: "social",
	id: `s${idx}`,
	observedAt: new Date(T0 + at * MINUTE + MINUTE - 1).toISOString(),
	confidenceScore: 0.8,
	payload: { metric: "pageviews", value: 4 * idx - 3 },
}));
const grouped = network(FEATURE_DIM + MARKET_GROUP_FIELDS.length, WIDTH, 0);
const RECORDS = {
	books: [],
	trades: CANDLES.A.map((bar, idx) =>
		summarizeTradeBar({
			timestamp: bar.timestamp,
			tradeCount: 10 + (idx % 3),
			volume: 100 + idx,
			buyVolume: 40 + (idx % 7),
			maxTradeQuantity: 5 + (idx % 4),
		})
	),
};
const manager = network(managerInputDim(WIDTH, "mean"), 2, 9);
const trainedNorms = createCandleNorms();
for (const bar of candlesOf(2)) {
	updateCandleNorms(trainedNorms, {
		...bar,
		close: 2 * bar.close,
	} as unknown as CandleData);
}
// An analyst manifest `normalization`, as the trainer writes it: a training window priced higher.
const TRAINED = JSON.parse(JSON.stringify({ candle: trainedNorms }));
const allocator = network(allocatorInputDim([WIDTH]), 2, 5);

const sha = (weights: Float32Array) =>
	createHash("sha256").update(new Uint8Array(weights.buffer)).digest("hex");

function entry(
	symbol: string,
	version: string,
	net: ReturnType<typeof network>,
	extra: object = {}
) {
	return {
		manifest: {
			symbol,
			version,
			weights: { sha256: sha(net.weights), length: net.weights.length },
			genome: net.genome,
			...extra,
		},
		bytes: new Uint8Array(net.weights.buffer),
	};
}

function store(
	over: {
		admissible?: boolean;
		badAnalyst?: boolean;
		noComponents?: boolean;
		signalAnalyst?: boolean;
		groupAnalyst?: boolean;
		normalization?: Record<string, unknown>;
	} = {}
) {
	const entries = [
		entry("allocator.default", "v1", allocator, {
			role: "allocator",
			components: over.noComponents
				? []
				: [{ symbol: "sector.s", version: "s1" }],
			admission: { admissible: over.admissible ?? true },
			riskLimits: LIMITS,
			replay: { intervalMs: MINUTE, simulator: SIMULATOR },
		}),
		entry("sector.s", "s1", manager, {
			role: "sector",
			pooling: "mean",
			components: analysts.map(({ symbol, version }) => ({ symbol, version })),
		}),
		...analysts.map(({ symbol, version, net }) =>
			entry(
				symbol,
				version,
				symbol === "analyst.A" && over.signalAnalyst
					? signalled
					: symbol === "analyst.A" && over.groupAnalyst
						? grouped
						: net,
				{
					role: "analyst",
					normalization: over.normalization,
					...(over.groupAnalyst &&
						symbol === "analyst.A" && {
							features: { fields: MARKET_GROUP_FIELDS },
						}),
					...(over.signalAnalyst &&
						symbol === "analyst.A" && {
							features: {
								fields: signalFieldNames([KEY]),
								signals: { assetId: "A", from: 0 },
							},
							normalization: { signals: { [KEY]: { mean: 0, std: 1 } } },
						}),
				}
			)
		),
	];
	if (over.badAnalyst) {
		entries[2].bytes = new Uint8Array(entries[2].bytes.length);
	}
	const find = (symbol: string, version: string) =>
		entries.find(
			(e) => e.manifest.symbol === symbol && e.manifest.version === version
		);
	return {
		manifest: jest.fn<(...args: any[]) => any>(
			async (symbol: string, version: string) => find(symbol, version)?.manifest
		),
		weights: jest.fn<(...args: any[]) => any>(
			async (symbol: string, version: string) => ({
				bytes: find(symbol, version)?.bytes,
			})
		),
	};
}

function build(
	over: {
		trainer?: ReturnType<typeof store>;
		loadWindow?: () => Promise<object[]>;
		send?: () => Promise<object>;
		peak?: { peak: number; equity: number; bar: number } | undefined;
		promoted?: { symbol: string; version: string }[];
		series?: Record<string, CandleData[]>;
		allocationDecided?: () => Promise<void>;
		held?: (symbol: string) => number;
		maxQuantity?: Record<string, number>;
	} = {}
) {
	const risk = {
		position: jest.fn<(...args: any[]) => any>(async (symbol: string) => ({
			quantity: over.held?.(symbol) ?? 0,
			openBuy: 0,
			openSell: 0,
		})),
		send: jest.fn<(...args: any[]) => any>(
			over.send ?? (async () => ({ status: "accepted", clientOrderId: "o" }))
		),
	};
	const highWater = {
		read: jest.fn<(...args: any[]) => any>(async () =>
			"peak" in over ? over.peak : { peak: 1, equity: 1, bar: 0 }
		),
		update: jest.fn<(...args: any[]) => any>(async () => 1),
	};
	const signals = {
		loadWindow: jest.fn<(...args: any[]) => any>(
			over.loadWindow ?? (async () => [])
		),
	};
	const marketRecords = jest.fn<(...args: any[]) => any>(async () => RECORDS);
	const audit = {
		promotionLoaded: jest.fn<(...args: any[]) => any>(),
		allocationDecided: jest.fn<(...args: any[]) => any>(
			over.allocationDecided ?? (async () => {})
		),
	};
	const tick = createDecisionTick({
		promoted: over.promoted ?? [{ symbol: "allocator.default", version: "v1" }],
		trainer: over.trainer ?? store(),
		scraper: {
			marketRecords,
			candles: jest.fn<(...args: any[]) => any>(
				async (
					symbol: string,
					from: number,
					to: number,
					_intervalMs?: number,
					signal?: AbortSignal
				) => {
					signal?.throwIfAborted();
					return (over.series ?? CANDLES)[symbol].filter(
						(c) => c.timestamp >= from && c.timestamp < to
					);
				}
			),
		},
		signals,
		risk,
		audit,
		engine: { record: jest.fn() },
		windowBars: BARS,
		allocatedCapital: CAPITAL,
		orderLimits: {
			orderNotionalPct: 1,
			priceBandPct: 0.01,
			maxQuantity: over.maxQuantity ?? {},
		},
		highWater,
		now: () => NOW,
	});
	return { tick, risk, highWater, signals, marketRecords, audit };
}

/** Analyst signals of the last bar {@link replayed} played. */
let replayedSignals: readonly number[][] = [];

/** The target shares of `replaySectors` itself on the same series, analyst A optionally on `signals`. */
function replayed(
	signals?: readonly object[],
	normalization?: Record<string, unknown>,
	records?: typeof RECORDS
) {
	let last: { symbol: string; share: number }[] = [];
	replaySectors({
		sectors: [
			{
				manager,
				pooling: "mean",
				assets: analysts.map(({ symbol, net }, idx) => ({
					symbol,
					analyst:
						idx === 0 && signals
							? signalled
							: idx === 0 && records
								? grouped
								: net,
					candles: CANDLES[SYMBOLS[idx]],
					normalization,
					records: idx === 0 ? records : undefined,
					signals:
						signals && idx === 0
							? {
									keys: [KEY],
									norms: { [KEY]: { mean: 0, std: 1 } },
									signals: signals as never,
								}
							: undefined,
				})),
			},
		],
		allocator: { network: allocator, limits: LIMITS },
		testFrom: 0,
		simulator: { ...SIMULATOR, maxExposureFraction: 1 },
		onBar: ({ targets, signals }) => {
			last = targets.map((t) => ({ ...t }));
			replayedSignals = signals;
		},
	});
	return last;
}

const counts = async (metric: typeof DECISION_SKIPPED_TOTAL) =>
	(await metric.get()).values;

beforeEach(() => {
	jest.clearAllMocks();
	DECISION_INTENTS_TOTAL.reset();
	DECISION_SKIPPED_TOTAL.reset();
	DECISION_TARGET_SHORTFALL_TOTAL.reset();
});

describe("hierarchy decisions (ADR-0076 §8)", () => {
	it("orders the target weights of replaySectors, as allocator.default", async () => {
		const { tick, risk, highWater } = build();
		await tick();
		const targets = replayed();
		expect(targets.some((t) => t.share > 0)).toBe(true);
		expect(risk.send).toHaveBeenCalledTimes(targets.length);
		for (const { symbol, share } of targets) {
			const market = symbol.replace("analyst.", "");
			const price = Number(CANDLES[market][BARS - 1].close);
			const sent = risk.send.mock.calls
				.map(([intent]) => intent as any)
				.find((intent) => intent.symbol === market);
			expect(sent.model).toEqual({
				symbol: "allocator.default",
				version: "v1",
			});
			expect(sent.side).toBe("buy");
			expect(sent.quantity).toBeCloseTo((share * CAPITAL) / price, 6);
			expect(sent.decisionId).toBe(`${market}:${BAR}`);
		}
		expect(highWater.update).toHaveBeenCalledWith(
			"v1",
			expect.objectContaining({ equity: expect.any(Number) })
		);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(targets.length);
	});

	it("publishes the view and confidence of each analyst its manager read (#5210)", async () => {
		const { tick, audit } = build();
		await tick();
		replayed();
		const [[decision]] = audit.allocationDecided.mock.calls;
		expect(decision.analysts).toEqual(
			SYMBOLS.map((symbol, idx) => ({
				sector: "sector.s",
				symbol,
				output: idx === 0 ? "distribution" : "vector",
				...analystView(replayedSignals[idx], ANALYST_GENES[idx]),
				horizon: ANALYST_GENES[idx].horizon,
				bar: BAR,
			}))
		);
		// Vector: its score level and `confidence` field; classes: the largest share.
		expect(decision.analysts[1].confidence).toBe(replayedSignals[1][1]);
		expect(decision.analysts[0].confidence).toBe(
			Math.max(...replayedSignals[0])
		);
	});

	it.each([
		["down", () => Promise.reject(new Error("bus down"))],
		["hanging", () => new Promise<void>(() => {})],
	])("a bus %s neither blocks nor delays the orders", async (_, publish) => {
		const { tick, risk } = build({ allocationDecided: publish });
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(replayed().length);
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([]);
	});

	const target = (symbol: string) =>
		((replayed().find((t) => t.symbol === `analyst.${symbol}`)?.share ?? 0) *
			CAPITAL) /
		Number(CANDLES[symbol][BARS - 1].close);
	it.each([
		["at its target", { held: target }, "at-target"],
		[
			"just below its target",
			{ held: (s: string) => target(s) * (1 - 1e-9) },
			"below-min-gap",
		],
		["capped to a zero slice", { maxQuantity: { A: 0, B: 0 } }, "sized"],
	])(
		"publishes the reason of each asset %s, no order out",
		async (_, over, reason) => {
			const { tick, audit } = build(over);
			await tick();
			const [[decision]] = audit.allocationDecided.mock.calls;
			expect(decision.assets).toEqual(
				SYMBOLS.map((symbol) => expect.objectContaining({ symbol, reason }))
			);
		}
	);

	it("starts the drawdown from the followed equity: a past gain is no drawdown", async () => {
		const fresh = build();
		await fresh.tick();
		const gained = build({ peak: { peak: 1.3, equity: 1.3, bar: 0 } });
		await gained.tick();
		expect(gained.risk.send.mock.calls).toEqual(fresh.risk.send.mock.calls);
		const [, stored] = gained.highWater.update.mock.calls[0];
		const [, first] = fresh.highWater.update.mock.calls[0];
		expect(stored.equity).toBeCloseTo(1.3 * first.equity, 9);
		expect(stored.peak).toBeGreaterThanOrEqual(1.3);
	});

	it("skips a pass whose last bar replaySectors dropped: no order, no high-water update", async () => {
		const bad = { ...CANDLES.A[BARS - 1], high: 1, low: 2 } as CandleData;
		const { tick, risk, highWater } = build({
			series: { ...CANDLES, A: [...CANDLES.A.slice(0, BARS - 1), bad] },
		});
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(highWater.update).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "inconsistent-bar" } }),
		]);
	});

	it("compounds the returns of the bars missed since the followed bar", async () => {
		const equities: number[] = [];
		replaySectors({
			sectors: [
				{
					manager,
					pooling: "mean",
					assets: analysts.map(({ symbol, net }, idx) => ({
						symbol,
						analyst: net,
						candles: CANDLES[SYMBOLS[idx]],
					})),
				},
			],
			allocator: { network: allocator, limits: LIMITS },
			testFrom: 0,
			simulator: { ...SIMULATOR, maxExposureFraction: 1 },
			onBar: ({ equity }) => equities.push(equity),
		});
		const last = equities.length - 1;
		const missed = build({
			peak: { peak: 1, equity: 1, bar: BAR - 3 * MINUTE },
		});
		await missed.tick();
		const [, stored] = missed.highWater.update.mock.calls[0];
		expect(stored.equity).toBeCloseTo(equities[last] / equities[last - 3], 9);
		const done = build({ peak: { peak: 1, equity: 1.2, bar: BAR } });
		await done.tick();
		expect(done.highWater.update.mock.calls[0][1].equity).toBe(1.2);
	});

	it("treats a window that starts after the followed bar as a lost high-water mark", async () => {
		const { tick, risk, highWater } = build({
			peak: { peak: 1, equity: 1, bar: 1 },
		});
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(highWater.update).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "high-water-lost" } }),
		]);
	});

	it("continues the candle statistics of each analyst manifest over the window (issue #5135)", async () => {
		const { tick, risk } = build({
			trainer: store({ normalization: TRAINED }),
		});
		await tick();
		const targets = replayed(undefined, TRAINED);
		expect(targets).not.toEqual(replayed());
		expect(replayed(undefined, {})).toEqual(replayed());
		const sent = risk.send.mock.calls.map(([intent]) => intent as any);
		expect(sent).toHaveLength(targets.length);
		for (const { symbol, share } of targets) {
			const market = symbol.replace("analyst.", "");
			const price = Number(CANDLES[market][BARS - 1].close);
			const intent = sent.find((i) => i.symbol === market);
			expect(intent.quantity).toBeCloseTo((share * CAPITAL) / price, 6);
		}
	});

	it("feeds an analyst with market groups its records over their fixed history, as replaySectors (ADR-0099)", async () => {
		const { tick, risk, marketRecords } = build({
			trainer: store({ groupAnalyst: true }),
		});
		await tick();
		expect(marketRecords).toHaveBeenCalledTimes(1);
		expect(marketRecords).toHaveBeenCalledWith(
			"A",
			BAR - Math.max(BARS, MARKET_LOOKBACK_BARS) * MINUTE,
			BAR + MINUTE,
			expect.any(AbortSignal)
		);
		const targets = replayed(undefined, undefined, RECORDS);
		expect(targets).not.toEqual(
			replayed(undefined, undefined, { books: [], trades: [] })
		);
		const sent = risk.send.mock.calls.map(([intent]) => intent as any);
		expect(sent).toHaveLength(targets.length);
		for (const { symbol, share } of targets) {
			const market = symbol.replace("analyst.", "");
			const price = Number(CANDLES[market][BARS - 1].close);
			const intent = sent.find((i) => i.symbol === market);
			expect(intent.quantity).toBeCloseTo((share * CAPITAL) / price, 6);
		}
	});

	it("decides nothing for an allocator that is not admissible", async () => {
		const { tick, risk } = build({ trainer: store({ admissible: false }) });
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "not-admissible" } }),
		]);
	});

	it("gives an allocator without components its own reason", async () => {
		const { tick } = build({ trainer: store({ noComponents: true }) });
		await tick();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "no-components" } }),
		]);
	});

	it("refuses once a model whose component fails its sha256", async () => {
		const trainer = store({ badAnalyst: true });
		const { tick, risk } = build({ trainer });
		await tick();
		const reads = trainer.weights.mock.calls.length;
		await tick();
		expect(trainer.weights).toHaveBeenCalledTimes(reads);
		expect(risk.send).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({
				labels: { reason: "weights-refused" },
				value: 1,
			}),
		]);
	});

	it("reads the signals of an analyst on its asset route to the bar's close (ADR-0081 §5)", async () => {
		const { tick, risk, signals } = build({
			trainer: store({ signalAnalyst: true }),
			loadWindow: async () => SIGNALS,
		});
		await tick();
		expect(signals.loadWindow).toHaveBeenCalledTimes(1);
		expect(signals.loadWindow).toHaveBeenCalledWith(
			"A",
			BAR + MINUTE - 30 * 86_400_000,
			BAR + MINUTE
		);
		const targets = replayed(SIGNALS);
		expect(targets).not.toEqual(replayed([]));
		const sent = risk.send.mock.calls.map(([intent]) => intent as any);
		expect(sent).toHaveLength(targets.length);
		for (const { symbol, share } of targets) {
			const market = symbol.replace("analyst.", "");
			const price = Number(CANDLES[market][BARS - 1].close);
			const intent = sent.find((i) => i.symbol === market);
			expect(intent.quantity).toBeCloseTo((share * CAPITAL) / price, 6);
		}
	});

	it("decides nothing on the bar when a signal read fails, and counts why", async () => {
		const { tick, risk, highWater } = build({
			trainer: store({ signalAnalyst: true }),
			loadWindow: async () => {
				throw new Error("down");
			},
		});
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(highWater.update).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "signals-unavailable" } }),
		]);
	});

	it("decides nothing when the high-water mark is lost", async () => {
		const { tick, risk, highWater } = build({ peak: undefined });
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(highWater.update).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "high-water-lost" } }),
		]);
	});

	it("aborts a hierarchy candle read at the scraper timeout and decides nothing", async () => {
		const timeout = jest
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(AbortSignal.abort());
		const { tick, risk, highWater } = build();
		await tick().catch(() => undefined);
		expect(timeout).toHaveBeenCalledWith(10_000);
		expect(risk.send).not.toHaveBeenCalled();
		expect(highWater.update).not.toHaveBeenCalled();
		timeout.mockRestore();
	});

	it.each([
		["decides", false],
		["throws", true],
	])(
		"never decides an asset twice on a bar: its own model stays out when the allocator %s",
		async (_, throws) => {
			const trainer = store();
			const { tick, risk, highWater } = build({
				trainer,
				promoted: [
					{ symbol: "A", version: "v9" },
					{ symbol: "allocator.default", version: "v1" },
				],
			});
			if (throws) {
				highWater.read.mockRejectedValue(new Error("down"));
			}
			await tick();
			expect(trainer.manifest).not.toHaveBeenCalledWith("A", "v9");
			const ids = risk.send.mock.calls.map(
				([intent]) => (intent as any).decisionId
			);
			expect(new Set(ids).size).toBe(ids.length);
			expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						labels: { reason: "covered-by-hierarchy" },
						value: 1,
					}),
				])
			);
		}
	);

	it("counts and logs the target risk-execution did not let through", async () => {
		const { tick, audit } = build({
			send: async () => ({
				status: "rejected",
				clientOrderId: "o",
				reason: "max_notional",
			}),
		});
		await tick();
		expect(await counts(DECISION_TARGET_SHORTFALL_TOTAL)).toEqual([
			expect.objectContaining({
				labels: { reason: "max_notional" },
				value: SYMBOLS.length,
			}),
		]);
		expect(warn).toHaveBeenCalledWith(
			"Target not reached",
			expect.objectContaining({ reason: "max_notional" })
		);
		expect(audit.allocationDecided.mock.calls[0][0]).toEqual(
			expect.objectContaining({
				assets: SYMBOLS.map((symbol) =>
					expect.objectContaining({ symbol, reason: "max_notional" })
				),
			})
		);
	});
});

describe("high-water mark", () => {
	const redis = () => {
		const kv = new Map<string, string>();
		return {
			kv,
			mget: async (...keys: string[]) => keys.map((key) => kv.get(key) ?? null),
			// The Lua script, played in memory.
			eval: async (
				_s: string,
				_n: number,
				k1: string,
				k2: string,
				k3: string,
				version: string,
				bar: string,
				equity: string,
				value: string
			) => {
				const cur = kv.get(k1);
				const known = kv.get(k2) === version;
				if (cur === undefined && known) {
					return null;
				}
				const peak =
					cur !== undefined && Number(cur) >= Number(value) ? cur : value;
				kv.set(k1, peak);
				if (Number(bar) > Number(kv.get(k3)?.split(" ")[0] ?? -1)) {
					kv.set(k3, `${bar} ${equity}`);
				}
				kv.set(k2, version);
				return peak;
			},
		};
	};

	it("starts a version at 1, never lowers the peak, keeps the newest equity, refuses a lost state", async () => {
		const store = redis();
		const hwm = new HighWaterMark(store);
		const start = { peak: 1, equity: 1, bar: 0 };
		expect(await hwm.read("v1")).toEqual(start);
		expect(await hwm.update("v1", { peak: 1.2, equity: 1.2, bar: 10 })).toBe(
			1.2
		);
		// Older bar: the peak is unchanged and the equity of bar 10 stays.
		expect(await hwm.update("v1", { peak: 1.1, equity: 1.1, bar: 5 })).toBe(
			1.2
		);
		expect(await hwm.read("v1")).toEqual({ peak: 1.2, equity: 1.2, bar: 10 });
		expect(await hwm.read("v2")).toEqual(start);
		store.kv.delete("trading-model:decision-consumer:hwm:v1");
		expect(await hwm.read("v1")).toBeUndefined();
		await expect(
			hwm.update("v1", { peak: 1.3, equity: 1.3, bar: 11 })
		).rejects.toThrow("is lost");
	});
});
