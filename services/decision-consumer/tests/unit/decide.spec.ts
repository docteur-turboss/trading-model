import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
	MARKET_GROUP_FIELDS,
	MARKET_LOOKBACK_BARS,
} from "@trading-model/model-runtime/features/market-groups";

const decideOnLastBar = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/model-runtime/replay", () => ({ decideOnLastBar }));
const warn = jest.fn();
const error = jest.fn();
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => ({ warn, error, info: jest.fn() }),
}));

import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import { signalFieldNames } from "@trading-model/model-runtime/features/signal-features";
import { createDecisionTick } from "../../src/application/decide";
import {
	DECISION_BAR_TO_SEND_SECONDS,
	DECISION_INTENTS_TOTAL,
	DECISION_PASS_DURATION_SECONDS,
	DECISION_SKIPPED_TOTAL,
} from "../../src/config/metrics";
import { orderLimitsFromEnv, parsePromoted } from "../../src/domain/decision";

const HOUR = 3_600_000;
const NOW = 100 * HOUR + 5 * 60_000;
const BAR = NOW - 60_000;
const WEIGHTS = new Uint8Array(8);
const SHA = createHash("sha256").update(WEIGHTS).digest("hex");
const MODEL = { symbol: "BTCUSDT", version: "v1" };

function manifest(admissible = true, intervalMs = 60_000, signals = 0) {
	return {
		features: { fields: [] as string[] },
		symbol: "BTCUSDT",
		version: "v1",
		weights: { sha256: SHA, length: 2 },
		genome: {
			network: { inputDim: FEATURE_DIM + AGENT_STATE_DIM + signals },
			rl: { horizon: {} },
		},
		admission: { admissible },
		replay: { intervalMs, simulator: { initialCash: 1_000 } },
	} as never;
}

function build(
	over: {
		bytes?: Uint8Array;
		held?: number;
		openBuy?: number;
		openSell?: number;
		promoted?: (typeof MODEL)[];
		notionalPct?: number;
		trainedBarsOnly?: boolean;
	} = {}
) {
	const risk = {
		position: jest.fn<(...args: any[]) => any>(async () => ({
			quantity: over.held ?? 0.005,
			openBuy: over.openBuy ?? 0,
			openSell: over.openSell ?? 0,
		})),
		send: jest.fn<(...args: any[]) => any>(async () => ({
			status: "accepted",
			clientOrderId: "o1",
		})),
	};
	const audit = {
		promotionLoaded: jest.fn<(...args: any[]) => any>(),
		allocationDecided: jest.fn<(...args: any[]) => any>(),
	};
	const trainer = {
		manifest: jest.fn<(...args: any[]) => any>(async () => manifest()),
		weights: jest.fn<(...args: any[]) => any>(async () => ({
			bytes: over.bytes ?? WEIGHTS,
		})),
	};
	// One bar, so the probe finds it; decideOnLastBar is mocked.
	const scraper = {
		candles: jest.fn<(...args: any[]) => any>(async () => [
			{ open: 1, high: 1, low: 1, close: 1 },
		]),
		marketRecords: jest.fn<(...args: any[]) => any>(async () => "records"),
	};
	const signals = {
		loadWindow: jest.fn<(...args: any[]) => any>(async () => ["signal"]),
	};
	let now = NOW;
	const tick = createDecisionTick({
		promoted: over.promoted ?? [MODEL],
		trainer,
		scraper,
		signals,
		risk,
		audit,
		engine: { record: jest.fn() },
		windowBars: 50,
		trainedBarsOnly: over.trainedBarsOnly,
		allocatedCapital: 1_000_000,
		orderLimits: {
			orderNotionalPct: over.notionalPct ?? 1,
			priceBandPct: 0.01,
			maxQuantity: {},
		},
		now: () => now,
	});
	const setNow = (v: number) => {
		now = v;
	};
	/** Moves to the next bar, whose decision targets `position`. */
	const nextBar = (position?: number) => {
		setNow(NOW + 60_000);
		target(BAR + 60_000, position);
	};
	const sent = (fields: object) =>
		expect(risk.send).toHaveBeenCalledWith(expect.objectContaining(fields));
	return {
		tick,
		risk,
		audit,
		trainer,
		scraper,
		signals,
		setNow,
		nextBar,
		sent,
	};
}

beforeEach(() => {
	jest.clearAllMocks();
	DECISION_INTENTS_TOTAL.reset();
	DECISION_SKIPPED_TOTAL.reset();
	target(BAR, 0.017345678912);
});

function target(barTimestamp: number, position = 0.5) {
	decideOnLastBar.mockReturnValue({ barTimestamp, price: 60_000, position });
}

const counts = async (metric: typeof DECISION_SKIPPED_TOTAL) =>
	(await metric.get()).values;

describe("decision tick", () => {
	it("decides a market group model on the window's books and trades (ADR-0099)", async () => {
		const { tick, trainer, scraper } = build();
		trainer.manifest.mockResolvedValue({
			...(manifest(true, 60_000, MARKET_GROUP_FIELDS.length) as object),
			features: { fields: MARKET_GROUP_FIELDS },
		});
		await tick();
		expect(scraper.marketRecords).toHaveBeenCalledWith(
			"BTCUSDT",
			BAR - MARKET_LOOKBACK_BARS * 60_000,
			BAR + 60_000,
			expect.any(AbortSignal)
		);
		expect(decideOnLastBar).toHaveBeenCalledWith(
			expect.objectContaining({ records: "records" })
		);
	});

	describe("signal inputs (ADR-0081 §5)", () => {
		const KEY = "BTC:social:pageviews";
		const withSignals = {
			...(manifest(true, 60_000, 3) as object),
			features: {
				fields: signalFieldNames([KEY]),
				signals: { assetId: "BTC", from: 0 },
			},
			normalization: { signals: { [KEY]: { mean: 1, std: 2 } } },
		};

		it("reads the 30 days to the bar's close on the asset route and decides on them", async () => {
			const { tick, trainer, signals, risk } = build();
			trainer.manifest.mockResolvedValue(withSignals);
			await tick();
			expect(signals.loadWindow).toHaveBeenCalledWith(
				"BTC",
				BAR + 60_000 - 30 * 86_400_000,
				BAR + 60_000
			);
			expect(decideOnLastBar).toHaveBeenCalledWith(
				expect.objectContaining({
					signals: {
						keys: [KEY],
						norms: { [KEY]: { mean: 1, std: 2 } },
						signals: ["signal"],
					},
				})
			);
			expect(risk.send).toHaveBeenCalled();
		});

		it("decides nothing on the bar when the read fails, and counts why", async () => {
			const { tick, trainer, signals, risk } = build();
			trainer.manifest.mockResolvedValue(withSignals);
			signals.loadWindow.mockRejectedValue(new Error("down"));
			await tick();
			expect(decideOnLastBar).not.toHaveBeenCalled();
			expect(risk.send).not.toHaveBeenCalled();
			expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
				expect.objectContaining({
					labels: { reason: "signals-unavailable" },
					value: 1,
				}),
			]);
		});

		it("reads the signals while the window is in flight, and a failed read still stops the bar", async () => {
			const { tick, trainer, scraper, signals, risk } = build();
			trainer.manifest.mockResolvedValue(withSignals);
			let started!: () => void;
			const signalRead = new Promise<void>((resolve) => {
				started = resolve;
			});
			const bar = [{ open: 1, high: 1, low: 1, close: 1 }];
			scraper.candles
				.mockResolvedValueOnce(bar)
				.mockImplementationOnce(async () => signalRead.then(() => bar));
			signals.loadWindow.mockImplementation(async () => {
				started();
				throw new Error("down");
			});
			await tick();
			expect(decideOnLastBar).not.toHaveBeenCalled();
			expect(risk.send).not.toHaveBeenCalled();
		});

		it("refuses a model without its signal normalization, the label without the key", async () => {
			const { tick, trainer, risk } = build();
			trainer.manifest.mockResolvedValue({ ...withSignals, normalization: {} });
			await tick();
			expect(risk.send).not.toHaveBeenCalled();
			expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
				expect.objectContaining({ labels: { reason: "signals-incomplete" } }),
			]);
		});
	});

	it("decides at most 4 symbols at once, one symbol's models one after the other, and a failing symbol stops no other", async () => {
		const symbols = ["A", "B", "C", "D", "E", "F"];
		const promoted = [
			...symbols.map((symbol) => ({ symbol, version: "v1" })),
			{ symbol: "A", version: "v2" },
		];
		const { tick, trainer, risk } = build({ promoted });
		trainer.manifest.mockImplementation(async (symbol, version) => ({
			...(manifest() as object),
			symbol,
			version,
		}));
		const events: string[] = [];
		let inFlight = 0;
		let peak = 0;
		trainer.weights.mockImplementation(async (symbol, version) => {
			events.push(`start ${symbol}${version}`);
			peak = Math.max(peak, ++inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight--;
			events.push(`end ${symbol}${version}`);
			if (symbol === "B") {
				throw new Error("trainer down");
			}
			return { bytes: WEIGHTS };
		});
		await tick();
		expect(peak).toBe(4);
		// A's second model runs after the first has loaded: it reuses the load, no second read.
		expect(events.filter((e) => e.startsWith("start A"))).toEqual([
			"start Av1",
		]);
		// B failed: the 5 other symbols still sent, once each.
		expect(risk.send).toHaveBeenCalledTimes(5);
	});

	it.each([
		["not-admissible", manifest(false)],
		["unsupported-interval", manifest(true, 7)],
		["incompatible-features", manifest(true, 60_000, 2)],
		["incompatible-features", manifest(true, 60_000, -1)],
	])("refuses a %s manifest once, without throwing", async (reason, m) => {
		const { tick, trainer, risk, audit } = build();
		trainer.manifest.mockResolvedValue(m);
		await tick();
		await tick();
		expect(trainer.manifest).toHaveBeenCalledTimes(1);
		expect(trainer.weights).not.toHaveBeenCalled();
		expect(audit.promotionLoaded).not.toHaveBeenCalled();
		expect(risk.send).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason }, value: 1 }),
		]);
	});

	it("refuses once a model whose weights fail sha256", async () => {
		const { tick, trainer, risk } = build({ bytes: new Uint8Array(8).fill(9) });
		await tick();
		await tick();
		expect(trainer.weights).toHaveBeenCalledTimes(1);
		expect(risk.send).not.toHaveBeenCalled();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({
				labels: { reason: "weights-refused" },
				value: 1,
			}),
		]);
	});

	it("reads a refused model again when a new version is promoted", async () => {
		const promoted = [MODEL];
		const { tick, trainer } = build({ promoted });
		trainer.manifest.mockResolvedValue(manifest(false));
		await tick();
		promoted[0] = { ...MODEL, version: "v2" };
		await tick();
		expect(trainer.manifest).toHaveBeenCalledTimes(2);
	});

	it("times the pass and the delay from the bar close to the send", async () => {
		DECISION_PASS_DURATION_SECONDS.reset();
		DECISION_BAR_TO_SEND_SECONDS.reset();
		await build().tick();
		const sum = async (h: typeof DECISION_BAR_TO_SEND_SECONDS) =>
			(await h.get()).values.filter((v) =>
				/_(count|sum)$/.test(v.metricName ?? "")
			);
		// BAR is NOW - 1 min and the model's bars last 1 min: sent as the bar closes.
		expect(
			(await sum(DECISION_BAR_TO_SEND_SECONDS)).map((v) => v.value)
		).toEqual([0, 1]);
		expect((await sum(DECISION_PASS_DURATION_SECONDS))[1].value).toBe(1);
	});

	it("sends no intent when the audit event is refused", async () => {
		const { tick, risk, audit } = build();
		audit.promotionLoaded.mockRejectedValueOnce(new Error("bus down"));
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
	});

	// Exposure cap: 1_000_000 of allocated capital x 0.1 / (60_000 x 1.01 / 0.99, worst market within the band, then the band) = 1.63366336 coin.
	it.each([
		["a sale bounded by the real position", 0, 0.005, "sell", 0.005],
		["a buy bounded by the room under the cap", 3, 1.6, "buy", 0.03366336],
		// The manifest cash is 1_000: not the base of the sizing.
		["a full target sized on the allocated capital", 3, 0, "buy", 1.63366336],
		["a close of a position below the minimum gap", 0, 0.000001, "sell", 1e-6],
		["the remaining gap after a restart, half filled", 0.5, 0.25, "buy", 0.25],
		["a sale net of the open sells", 0, 0.5, "sell", 0.3, { openSell: 0.2 }],
		[
			"a sale bounded despite an open buy",
			0,
			0.5,
			"sell",
			0.3,
			{ openBuy: 0.5, openSell: 0.2 },
		],
		[
			"a buy under the cap counting an open sell as filled",
			3,
			0,
			"buy",
			1.83366336,
			{ openSell: 0.2 },
		],
		[
			"a buy under the cap net of open buys",
			3,
			0,
			"buy",
			0.63366336,
			{ openBuy: 1 },
		],
	])(
		"sends %s",
		async (_case, position, held, side, quantity, open: {
			openBuy?: number;
			openSell?: number;
		} = {}) => {
			target(BAR, position);
			const { tick, sent } = build({ held, ...open });
			await tick();
			sent({ side, quantity });
		}
	);

	// Minimum gap: 1_000_000 of allocated capital x 0.0001 = 100 of notional, 0.00166667 coin at 60_000.
	it.each([
		["a flat target when flat", 0, 0, ""],
		["a target already held", 0.5, 0.5, ""],
		["a buy gap below the minimum", 0.50000002, 0.5, "below-min-gap"],
		["a sale gap below the minimum", 0.499, 0.5, "below-min-gap"],
		["a room below the minimum", 3, 1.666666, "no-room"],
		["a position above the cap", 3, 2, "no-room"],
		["a residue left by a close", 0, 9.99999949513608e-9, "below-min-gap"],
		["a negative residue", 0, -9.99999949513608e-9, "below-min-gap"],
		["a target covered by an open buy", 0.5, 0, "", { openBuy: 0.5 }],
		["a flat target with only a buy open", 0, 0, "no-room", { openBuy: 0.5 }],
	])(
		"holds on %s",
		async (_case, position, held, reason, open: {
			openBuy?: number;
			openSell?: number;
		} = {}) => {
			target(BAR, position);
			const { tick, risk } = build({ held, ...open });
			await tick();
			expect(risk.send).not.toHaveBeenCalled();
			expect(await counts(DECISION_INTENTS_TOTAL)).toEqual([
				expect.objectContaining({ labels: { outcome: "hold", reason } }),
			]);
		}
	);

	it.each([
		[false, false, 1],
		[true, false, 0],
		[true, true, 1],
	])(
		"with trainedBarsOnly %s and decisionBar %s sends %i intent",
		async (trainedBarsOnly, decisionBar, sends) => {
			decideOnLastBar.mockReturnValue({
				barTimestamp: BAR,
				price: 60_000,
				position: 0.5,
				decisionBar,
			});
			const { tick, risk } = build({ trainedBarsOnly });
			await tick();
			expect(risk.send).toHaveBeenCalledTimes(sends);
		}
	);

	it("sends one intent per bar with a decision id fixed by symbol and bar", async () => {
		const { tick, risk, scraper, setNow, nextBar, sent } = build();
		// Off the minute boundary: the bar close time would differ from the decision time.
		setNow(NOW + 30_000);
		await tick();
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
		sent({
			decisionId: `BTCUSDT:${BAR}`,
			side: "buy",
			quantity: 0.01234567,
			referencePrice: 60_000,
			referenceAt: NOW + 30_000,
		});
		expect(scraper.candles).toHaveBeenCalledWith(
			"BTCUSDT",
			BAR - 50 * 60_000,
			BAR + 60_000,
			60_000,
			expect.any(AbortSignal)
		);
		// A restart forgets the last bar: the same bar gives the same identifier.
		const restarted = build();
		await restarted.tick();
		restarted.sent({ decisionId: `BTCUSDT:${BAR}` });
		nextBar(0);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(2);
	});

	it("splits a gap above the per-order cap into slices that pass risk-execution", async () => {
		// Cap 0.05 x 1 000 000 / (60 000 x 1.01) = 0.82508250: a gap of 1.5 takes 2 orders.
		target(BAR, 1.5);
		const { tick, risk } = build({ held: 0, notionalPct: 0.05 });
		await tick();
		const sent = risk.send.mock.calls.map(([intent]) => intent);
		expect(sent.map((i) => i.decisionId)).toEqual([
			`BTCUSDT:${BAR}`,
			`BTCUSDT:${BAR}:1`,
		]);
		expect(sent.map((i) => i.allowRepeat)).toEqual([undefined, true]);
		expect(sent.reduce((sum, i) => sum + i.quantity, 0)).toBeCloseTo(1.5, 7);
		for (const i of sent) {
			expect(i.quantity * 60_000 * 1.01).toBeLessThanOrEqual(50_000);
		}
	});

	it("resends the remainder of a partly sent order under the next rank", async () => {
		target(BAR, 1.5);
		const { tick, risk } = build({ held: 0, notionalPct: 0.05 });
		risk.send.mockResolvedValueOnce({ status: "accepted" });
		risk.send.mockRejectedValueOnce(new Error("down"));
		await tick();
		risk.position.mockResolvedValue({
			quantity: 0,
			openBuy: 0.81683168,
			openSell: 0,
		});
		risk.send.mockResolvedValue({ status: "accepted" });
		await tick();
		const sent = risk.send.mock.calls.map(([intent]) => intent);
		expect(sent.map((i) => i.decisionId)).toEqual([
			`BTCUSDT:${BAR}`,
			`BTCUSDT:${BAR}:1`,
			`BTCUSDT:${BAR}:1`,
		]);
		expect(sent[2].quantity).toBeCloseTo(0.68316832, 7);
	});

	it("sends 0.29 whole and nothing when the cap rounds to 0", async () => {
		target(BAR, 0.29);
		const a = build({ held: 0 });
		await a.tick();
		expect(a.risk.send.mock.calls[0][0].quantity).toBe(0.29);
		target(BAR, 0.29);
		const b = build({ held: 0, notionalPct: 1e-12 });
		await b.tick();
		expect(b.risk.send).not.toHaveBeenCalled();
	});

	it("stops the slices at the first rejection", async () => {
		target(BAR, 1.5);
		const { tick, risk } = build({ held: 0, notionalPct: 0.05 });
		risk.send.mockResolvedValueOnce({
			status: "rejected",
			reason: "rate_symbol",
			clientOrderId: "o1",
		});
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
	});

	it.each([
		// No `original`: order pruned, or a risk-execution of the previous release.
		[undefined, { outcome: "received", reason: "" }],
		[{ status: "filled" }, { outcome: "received", reason: "" }],
		[
			{ status: "rejected", reason: "stale_price" },
			{ outcome: "rejected", reason: "stale_price" },
		],
		[{ status: "broker_rejected" }, { outcome: "broker_rejected", reason: "" }],
	])("counts a duplicate whose first order is %j", async (original, labels) => {
		const { tick, risk } = build();
		risk.send.mockResolvedValueOnce({
			status: "rejected",
			reason: "duplicate_client_order_id",
			clientOrderId: "o1",
			original,
		});
		await tick();
		expect(await counts(DECISION_INTENTS_TOTAL)).toEqual(
			expect.arrayContaining([expect.objectContaining({ labels, value: 1 })])
		);
	});

	it("keeps the gap after duplicate slices (restart mid-bar) and sends it at a free rank", async () => {
		target(BAR, 1.5);
		const { tick, risk } = build({ held: 0, notionalPct: 0.05 });
		const dup = {
			status: "rejected",
			reason: "duplicate_client_order_id",
			clientOrderId: "o1",
			original: { status: "filled" },
		};
		risk.send.mockResolvedValueOnce(dup).mockResolvedValueOnce(dup);
		await tick();
		const ids = risk.send.mock.calls.map((c: any[]) => c[0].decisionId);
		expect(ids.length).toBeGreaterThan(2);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids[2]).toBe(`BTCUSDT:${BAR}:2`);
	});

	it("stops after a bounded run of duplicates when risk always answers one", async () => {
		target(BAR, 1.5);
		const { tick, risk } = build({ held: 0, notionalPct: 0.05 });
		risk.send.mockResolvedValue({
			status: "rejected",
			reason: "duplicate_client_order_id",
			clientOrderId: "o1",
			original: { status: "filled" },
		});
		await tick();
		expect(risk.send.mock.calls.length).toBeLessThanOrEqual(20);
	});

	it("counts a rejection by its reason and sends the full gap again on the next bar", async () => {
		target(BAR);
		const { tick, risk, nextBar, sent } = build({ held: 0 });
		risk.send.mockResolvedValueOnce({
			status: "rejected",
			reason: "price_band",
			clientOrderId: "o1",
		});
		await tick();
		expect(await counts(DECISION_INTENTS_TOTAL)).toEqual([
			expect.objectContaining({
				labels: { outcome: "rejected", reason: "price_band" },
			}),
		]);
		nextBar();
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(2);
		sent({ side: "buy", quantity: 0.5 });
	});

	it("decides nothing until the bar is in, then catches up the gap (missing-bar)", async () => {
		target(BAR);
		const { tick, risk, sent } = build({ held: 0.1 });
		decideOnLastBar.mockReturnValueOnce({ barTimestamp: BAR - 60_000 });
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
		sent({ side: "buy", quantity: 0.4 });
	});

	it("reads the window only once the bar is in, and skips on too few bars", async () => {
		const { tick, risk, scraper } = build();
		scraper.candles.mockResolvedValueOnce([]);
		await tick();
		expect(scraper.candles.mock.calls).toEqual([
			["BTCUSDT", BAR, BAR + 60_000, 60_000, expect.any(AbortSignal)],
		]);
		expect(decideOnLastBar).not.toHaveBeenCalled();
		// A gap leaves fewer than the minimum bars.
		decideOnLastBar.mockReturnValueOnce(undefined);
		await tick();
		expect(scraper.candles).toHaveBeenCalledTimes(3);
		expect(risk.send).not.toHaveBeenCalled();
	});

	it("names an inconsistent candle apart from a gap when the window is too short", async () => {
		const { tick, scraper } = build();
		scraper.candles.mockResolvedValue([{ open: 1, high: 1, low: 2, close: 1 }]);
		decideOnLastBar.mockReturnValue(undefined);
		await tick();
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "inconsistent-bar" } }),
		]);
	});

	it("counts every skip and logs it only when it changes", async () => {
		const { tick, risk, nextBar } = build();
		decideOnLastBar.mockReturnValue(undefined);
		await tick();
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(await counts(DECISION_SKIPPED_TOTAL)).toEqual([
			expect.objectContaining({ labels: { reason: "gap" }, value: 2 }),
		]);
		const failed = (from: number) =>
			new Error(`HTTP 503 on GET /candles?from=${from}`);
		risk.position.mockRejectedValueOnce(failed(1));
		risk.position.mockRejectedValueOnce(failed(2));
		target(BAR);
		await tick();
		await tick();
		expect(warn).toHaveBeenCalledTimes(2);
		expect(error).toHaveBeenCalledTimes(1);
		// A decision clears the state: the same skip is logged again.
		risk.position.mockResolvedValue({ quantity: 0.5, openBuy: 0, openSell: 0 });
		await tick();
		nextBar();
		decideOnLastBar.mockReturnValue(undefined);
		await tick();
		expect(warn).toHaveBeenCalledTimes(3);
	});
});

it("parses the promotion list and refuses a symbol twice or a bad entry", () => {
	expect(parsePromoted("BTCUSDT@v1, ETHUSDT@v2")).toHaveLength(2);
	expect(parsePromoted("")).toEqual([]);
	for (const bad of ["BTCUSDT@v1,BTCUSDT@v2", "BTCUSDT", "../x@v1", "a@b@c"]) {
		expect(() => parsePromoted(bad)).toThrow();
	}
});

it("reads the per-order caps with risk-execution's defaults and refuses one above its ceiling", () => {
	const env = {
		RISK_LIMITS_JSON: "{}",
		RISK_INSTRUMENTS: '{"BTCUSDT":{"maxQuantity":2}}',
	};
	expect(orderLimitsFromEnv(env)).toEqual({
		orderNotionalPct: 0.05,
		priceBandPct: 0.01,
		maxQuantity: { BTCUSDT: 2 },
	});
	expect(() =>
		orderLimitsFromEnv({ ...env, RISK_LIMITS_JSON: '{"priceBandPct":0.06}' })
	).toThrow();
});
