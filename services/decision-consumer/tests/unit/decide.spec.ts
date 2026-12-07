import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const decideOnLastBar = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/model-runtime/replay", () => ({ decideOnLastBar }));
const warn = jest.fn();
const error = jest.fn();
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => ({ warn, error, info: jest.fn() }),
}));

import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import { verifyModel } from "@trading-model/model-runtime/model-manifest";
import {
	createDecisionTick,
	startDecisionLoop,
} from "../../src/application/decide";
import {
	DECISION_BAR_TO_SEND_SECONDS,
	DECISION_INTENTS_TOTAL,
	DECISION_PASS_DURATION_SECONDS,
	DECISION_SKIPPED_TOTAL,
} from "../../src/config/metrics";
import { parsePromoted } from "../../src/domain/decision";

const HOUR = 3_600_000;
const NOW = 100 * HOUR + 5 * 60_000;
const BAR = NOW - 60_000;
const WEIGHTS = new Uint8Array(8);
const SHA = createHash("sha256").update(WEIGHTS).digest("hex");
const MODEL = { symbol: "BTCUSDT", version: "v1" };

function manifest(admissible: boolean, intervalMs = 60_000, signals = 0) {
	return {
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

function build(over: { admissible?: boolean; bytes?: Uint8Array } = {}) {
	const risk = {
		position: jest.fn<(...args: any[]) => any>(async () => 0.005),
		send: jest.fn<(...args: any[]) => any>(async () => ({
			status: "accepted",
			clientOrderId: "o1",
		})),
	};
	const audit = { promotionLoaded: jest.fn<(...args: any[]) => any>() };
	const trainer = {
		manifest: jest.fn<(...args: any[]) => any>(async () =>
			manifest(over.admissible ?? true)
		),
		weights: jest.fn<(...args: any[]) => any>(async () => ({
			bytes: over.bytes ?? WEIGHTS,
		})),
	};
	// One bar, so the probe finds it; decideOnLastBar is mocked.
	const scraper = {
		candles: jest.fn<(...args: any[]) => any>(async () => [{}]),
	};
	let now = NOW;
	const tick = createDecisionTick({
		promoted: [MODEL],
		trainer,
		scraper,
		risk,
		audit,
		windowBars: 50,
		allocatedCapital: 1_000_000,
		now: () => now,
	});
	return {
		tick,
		risk,
		audit,
		trainer,
		scraper,
		setNow: (v: number) => {
			now = v;
		},
	};
}

beforeEach(() => {
	jest.clearAllMocks();
	DECISION_INTENTS_TOTAL.reset();
	DECISION_SKIPPED_TOTAL.reset();
	decideOnLastBar.mockReturnValue({
		barTimestamp: BAR,
		price: 60_000,
		position: 0.017345678912,
	});
});

const target = (barTimestamp: number, position = 0.5) =>
	decideOnLastBar.mockReturnValue({ barTimestamp, price: 60_000, position });

describe("decision tick", () => {
	it("sends no intent for a model that is not admissible", async () => {
		const { tick, risk, audit } = build({ admissible: false });
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(audit.promotionLoaded).not.toHaveBeenCalled();
	});

	it("reads a refused model once, and again when a new version is promoted", async () => {
		const { trainer, risk, audit, scraper } = build();
		trainer.manifest.mockImplementation(async () => manifest(false));
		const promoted = [MODEL];
		const tick = createDecisionTick({
			promoted,
			trainer,
			scraper,
			risk,
			audit,
			windowBars: 50,
			allocatedCapital: 1_000_000,
			now: () => NOW,
		});
		await tick();
		await tick();
		expect(trainer.manifest).toHaveBeenCalledTimes(1);
		promoted[0] = { ...MODEL, version: "v2" };
		await tick();
		expect(trainer.manifest).toHaveBeenCalledTimes(2);
	});

	it("refuses a manifest with signal inputs without throwing", async () => {
		const { tick, trainer, risk } = build();
		trainer.manifest.mockImplementation(async () => manifest(true, 60_000, 2));
		await tick();
		await tick();
		expect(trainer.weights).not.toHaveBeenCalled();
		expect(trainer.manifest).toHaveBeenCalledTimes(1);
		expect(risk.send).not.toHaveBeenCalled();
	});

	it("sends no intent for a model that is not promoted", async () => {
		const { risk, trainer } = build();
		const none = createDecisionTick({
			promoted: [],
			trainer,
			scraper: { candles: async () => [] },
			risk,
			audit: { promotionLoaded: async () => undefined },
			windowBars: 50,
			allocatedCapital: 1_000_000,
		});
		await none();
		expect(trainer.manifest).not.toHaveBeenCalled();
		expect(risk.send).not.toHaveBeenCalled();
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

	it("refuses weights that differ from the manifest", async () => {
		const { tick, risk } = build({
			bytes: new Uint8Array(WEIGHTS.length).fill(9),
		});
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
	});

	it("never sells more than the real position, nothing when flat", async () => {
		decideOnLastBar.mockReturnValue({
			barTimestamp: BAR,
			price: 60_000,
			position: 0,
		});
		const { tick, risk } = build();
		await tick();
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "sell", quantity: 0.005 })
		);
		const flat = build();
		flat.risk.position.mockResolvedValueOnce(0);
		await flat.tick();
		expect(flat.risk.send).not.toHaveBeenCalled();
	});

	it("bounds a buy by the room left under the exposure cap", async () => {
		// cap = 1_000_000 x 0.1 / 60_000 = 1.667 coin; 1.66 already held
		decideOnLastBar.mockReturnValue({
			barTimestamp: BAR,
			price: 60_000,
			position: 3,
		});
		const { tick, risk } = build();
		risk.position.mockResolvedValue(1.66);
		await tick();
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "buy", quantity: 0.00666666 })
		);
		const full = build();
		full.risk.position.mockResolvedValue(2);
		await full.tick();
		expect(full.risk.send).not.toHaveBeenCalled();
	});

	it("sizes a full target on the allocated capital, not the manifest cash", async () => {
		// manifest cash 1_000, allocated 1_000_000: 1_000_000 x 0.1 / 60_000 coin
		decideOnLastBar.mockReturnValue({
			barTimestamp: BAR,
			price: 60_000,
			position: 3,
		});
		const { tick, risk } = build();
		risk.position.mockResolvedValue(0);
		await tick();
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "buy", quantity: 1.66666666 })
		);
	});

	// Minimum gap: 1_000_000 of allocated capital x 0.0001 = 100 of notional, 0.00166667 coin at 60_000.
	it.each([
		["a buy gap below the minimum", 0.50000002, 0.5, "below-min-gap"],
		["a sale gap below the minimum", 0.499, 0.5, "below-min-gap"],
		["a room below the minimum", 3, 1.666666, "no-room"],
		["a residue left by a close", 0, 9.99999949513608e-9, "below-min-gap"],
		["a negative residue", 0, -9.99999949513608e-9, "below-min-gap"],
	])("holds on %s", async (_case, position, held, reason) => {
		target(BAR, position);
		const { tick, risk } = build();
		risk.position.mockResolvedValue(held);
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect((await DECISION_INTENTS_TOTAL.get()).values).toEqual([
			expect.objectContaining({ labels: { outcome: "hold", reason } }),
		]);
	});

	it("closes a position smaller than the minimum gap", async () => {
		target(BAR, 0);
		const { tick, risk } = build();
		risk.position.mockResolvedValue(0.000001);
		await tick();
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "sell", quantity: 0.000001 })
		);
	});

	it("sends one intent per bar with a decision id fixed by symbol and bar", async () => {
		const { tick, risk, scraper, setNow } = build();
		// Off the minute boundary: the bar close time would differ from the decision time.
		setNow(NOW + 30_000);
		await tick();
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({
				decisionId: `BTCUSDT:${BAR}`,
				side: "buy",
				quantity: 0.01234567,
				referencePrice: 60_000,
				referenceAt: NOW + 30_000,
			})
		);
		expect(scraper.candles).toHaveBeenCalledWith(
			"BTCUSDT",
			BAR - 50 * 60_000,
			BAR + 60_000,
			60_000
		);
		// A restart forgets the last bar: the same bar gives the same identifier.
		const restarted = build();
		await restarted.tick();
		expect(restarted.risk.send.mock.calls[0][0].decisionId).toBe(
			`BTCUSDT:${BAR}`
		);
		decideOnLastBar.mockReturnValue({
			barTimestamp: BAR + 60_000,
			price: 1,
			position: 0,
		});
		setNow(NOW + 60_000);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(2);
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
		const counts = (await DECISION_INTENTS_TOTAL.get()).values;
		expect(counts).toEqual([expect.objectContaining({ labels, value: 1 })]);
	});

	it("counts a rejection by its reason and a hold without sending", async () => {
		const { tick, risk, setNow } = build();
		risk.send.mockResolvedValueOnce({
			status: "rejected",
			reason: "price_band",
			clientOrderId: "o2",
		});
		await tick();
		decideOnLastBar.mockReturnValue({
			barTimestamp: BAR + 60_000,
			price: 1,
			position: 0.005,
		});
		setNow(NOW + 60_000);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
		const counts = (await DECISION_INTENTS_TOTAL.get()).values;
		expect(counts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					labels: { outcome: "rejected", reason: "price_band" },
					value: 1,
				}),
				expect.objectContaining({
					labels: { outcome: "hold", reason: "" },
					value: 1,
				}),
			])
		);
	});

	it("sends the full gap again on the next bar after a rejected order", async () => {
		target(BAR);
		const { tick, risk, setNow } = build();
		risk.position.mockResolvedValue(0);
		risk.send.mockResolvedValueOnce({
			status: "rejected",
			reason: "price_band",
			clientOrderId: "o1",
		});
		await tick();
		target(BAR + 60_000);
		setNow(NOW + 60_000);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(2);
		expect(risk.send).toHaveBeenLastCalledWith(
			expect.objectContaining({ side: "buy", quantity: 0.5 })
		);
	});

	it("catches up the gap after a skipped pass (missing-bar)", async () => {
		target(BAR - 60_000);
		const { tick, risk, setNow } = build();
		risk.position.mockResolvedValue(0.1);
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		target(BAR + 60_000);
		setNow(NOW + 60_000);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "buy", quantity: 0.4 })
		);
	});

	it("sends only the remaining gap after a restart with a partial position", async () => {
		target(BAR);
		const first = build();
		first.risk.position.mockResolvedValue(0);
		await first.tick();
		expect(first.risk.send).toHaveBeenLastCalledWith(
			expect.objectContaining({ quantity: 0.5 })
		);
		// New tick: nothing remembered, the real position is half filled.
		const restarted = build();
		restarted.risk.position.mockResolvedValue(0.25);
		await restarted.tick();
		expect(restarted.risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "buy", quantity: 0.25 })
		);
	});

	it("buys up to the target for a model already long in its window, then holds", async () => {
		target(BAR);
		const { tick, risk, setNow } = build();
		risk.position.mockResolvedValue(0);
		await tick();
		expect(risk.send).toHaveBeenCalledWith(
			expect.objectContaining({ side: "buy", quantity: 0.5 })
		);
		risk.position.mockResolvedValue(0.5);
		target(BAR + 60_000);
		setNow(NOW + 60_000);
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
	});

	it("decides nothing when the last bar is not in yet, and retries", async () => {
		const { tick, risk } = build();
		decideOnLastBar.mockReturnValueOnce({
			barTimestamp: BAR - 60_000,
			price: 1,
		});
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		await tick();
		expect(risk.send).toHaveBeenCalledTimes(1);
	});

	it("reads the window only once the bar is in, and skips on too few bars", async () => {
		const { tick, risk, scraper } = build();
		scraper.candles.mockResolvedValueOnce([]);
		await tick();
		expect(scraper.candles.mock.calls).toEqual([
			["BTCUSDT", BAR, BAR + 60_000, 60_000],
		]);
		expect(decideOnLastBar).not.toHaveBeenCalled();
		// A gap leaves fewer than the minimum bars.
		decideOnLastBar.mockReturnValueOnce(undefined);
		await tick();
		expect(scraper.candles).toHaveBeenCalledTimes(3);
		expect(risk.send).not.toHaveBeenCalled();
		expect((await DECISION_SKIPPED_TOTAL.get()).values).toEqual([
			expect.objectContaining({ labels: { reason: "missing-bar" }, value: 2 }),
		]);
	});

	it("counts every skip and logs it only when it changes", async () => {
		const { tick, risk, setNow } = build();
		decideOnLastBar.mockReturnValue(undefined);
		await tick();
		await tick();
		expect(risk.send).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(1);
		expect((await DECISION_SKIPPED_TOTAL.get()).values).toEqual([
			expect.objectContaining({ labels: { reason: "missing-bar" }, value: 2 }),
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
		risk.position.mockResolvedValue(0.5);
		await tick();
		decideOnLastBar.mockReturnValue(undefined);
		setNow(NOW + 60_000);
		await tick();
		expect(warn).toHaveBeenCalledTimes(3);
	});
});

describe("domain", () => {
	it("parses the promotion list and refuses a symbol twice or a bad entry", () => {
		expect(parsePromoted("BTCUSDT@v1, ETHUSDT@v2")).toHaveLength(2);
		expect(parsePromoted("")).toEqual([]);
		expect(() => parsePromoted("BTCUSDT@v1,BTCUSDT@v2")).toThrow();
		expect(() => parsePromoted("BTCUSDT")).toThrow();
		expect(() => parsePromoted("../x@v1")).toThrow();
	});

	it("refuses a manifest of another model or a wrong byte length", () => {
		const m = manifest(true) as never as { weights: { length: number } };
		expect(() =>
			verifyModel({
				model: { symbol: "ETHUSDT", version: "v1" },
				manifest: m as never,
				weights: WEIGHTS,
			})
		).toThrow(/not the expected/);
		m.weights.length = 3;
		expect(() =>
			verifyModel({
				model: MODEL,
				manifest: m as never,
				weights: WEIGHTS,
			})
		).toThrow(/float32/);
	});
});

describe("startDecisionLoop", () => {
	it("does not stack passes, survives a failed one and stops", async () => {
		jest.useFakeTimers();
		let fail: (error: Error) => void = () => {};
		const tick = jest.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					fail = reject;
				})
		);
		const stop = startDecisionLoop(tick, 10 as never);
		await jest.advanceTimersByTimeAsync(30);
		expect(tick).toHaveBeenCalledTimes(1);

		fail(new Error("down"));
		await jest.advanceTimersByTimeAsync(10);
		expect(tick).toHaveBeenCalledTimes(2);

		let stopped = false;
		void stop().then(() => {
			stopped = true;
		});
		await jest.advanceTimersByTimeAsync(0);
		expect(stopped).toBe(false);
		fail(new Error("down"));
		await jest.advanceTimersByTimeAsync(30);
		expect(stopped).toBe(true);
		expect(tick).toHaveBeenCalledTimes(2);
		jest.useRealTimers();
	});
});
