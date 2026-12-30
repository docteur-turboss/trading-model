import { direction, isRight, Reliability } from "../../src/domain/reliability";

const MS = 60_000;
const candles = (closes: number[]) => ({
	intervalMs: MS,
	classes: new Map([["BTCUSDT", 3]]),
	candles: new Map([
		[
			"BTCUSDT",
			closes.map((close, idx) => ({ timestamp: idx * MS, close }) as never),
		],
	]),
});
const advice = (bar: number, view: number) => [
	{
		sector: "sector.crypto",
		symbol: "BTCUSDT",
		output: "vector" as const,
		view,
		confidence: 1,
		horizon: 1,
		bar: bar * MS,
	},
];

describe("right or wrong", () => {
	it("compares the direction with the sign of the return, neutral included", () => {
		expect(isRight(1, 0.01)).toBe(true);
		expect(isRight(1, -0.01)).toBe(false);
		expect(isRight(-1, -0.01)).toBe(true);
		expect(isRight(0, 0)).toBe(true);
		expect(isRight(0, 0.01)).toBe(false);
		expect(isRight(1, 0)).toBe(false);
	});

	it("reads a class index around the middle class, a score by its sign", () => {
		expect(direction({ output: "distribution", view: 0 }, 3)).toBe(-1);
		expect(direction({ output: "distribution", view: 1 }, 3)).toBe(0);
		expect(direction({ output: "distribution", view: 2 }, 3)).toBe(1);
		expect(direction({ output: "vector", view: -0.5 }, 5)).toBe(-1);
	});
});

describe("Reliability", () => {
	/** `count` right advices (price rises each bar), one per bar; the last one is not due yet. */
	const run = (count: number, version = "v1") => {
		const reliability = new Reliability();
		const closes = Array.from({ length: count + 1 }, (_, idx) => 100 + idx);
		for (let bar = 0; bar <= count; bar++) {
			reliability.update(
				version,
				advice(bar, 1),
				candles(closes.slice(0, bar + 1))
			);
		}
		return reliability;
	};

	it("counts no advice before its horizon is over", () => {
		const reliability = new Reliability();
		reliability.update("v1", advice(0, 1), candles([100]));
		expect(reliability.read("BTCUSDT")).toEqual({ judged: 0 });
	});

	it("has no reliability under 20 judged advices, then computes it", () => {
		expect(run(19).read("BTCUSDT")).toEqual({ judged: 19 });
		expect(run(20).read("BTCUSDT")).toEqual({ judged: 20, reliability: 1 });
	});

	it("keeps the latest 100: the oldest, wrong one stops counting", () => {
		const reliability = new Reliability();
		// first advice wrong (price falls after it), then 100 right ones
		const closes = [100, 99, ...Array.from({ length: 101 }, (_, i) => 100 + i)];
		for (let bar = 0; bar < closes.length; bar++) {
			reliability.update(
				"v1",
				advice(bar, 1),
				candles(closes.slice(0, bar + 1))
			);
		}
		expect(reliability.read("BTCUSDT")).toEqual({
			judged: 100,
			reliability: 1,
		});
	});

	it("does not mix model versions", () => {
		const reliability = run(20);
		reliability.update("v2", advice(30, 1), candles(new Array(31).fill(100)));
		expect(reliability.read("BTCUSDT")).toEqual({ judged: 0 });
	});
});
