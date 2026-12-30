import { isRight, Reliability } from "../../src/domain/reliability";

const MS = 60_000;
const candles = (closes: number[]) => ({
	intervalMs: MS,
	bounds: new Map([["BTCUSDT", []]]),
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
	const score = { output: "vector", bounds: [] } as const;
	const classes = { output: "distribution", bounds: [0.001, 0.003] } as const;

	it("a score is right with the sign of the return, neutral included", () => {
		expect(isRight({ ...score, view: 1 }, 0.01)).toBe(true);
		expect(isRight({ ...score, view: 1 }, -0.01)).toBe(false);
		expect(isRight({ ...score, view: 0 }, 0)).toBe(true);
		expect(isRight({ ...score, view: 0 }, 0.01)).toBe(false);
	});

	it("a class is right when the return falls within its bounds", () => {
		expect(isRight({ ...classes, view: 0 }, 0.0005)).toBe(true);
		expect(isRight({ ...classes, view: 1 }, 0.002)).toBe(true);
		expect(isRight({ ...classes, view: 1 }, 0.003)).toBe(false);
		expect(isRight({ ...classes, view: 2 }, 0.003)).toBe(true);
	});
});

describe("Reliability", () => {
	/** `count` right advices (price rises each bar), after the `before` closes; the last one is not due yet. */
	const run = (count: number, before: number[] = []) => {
		const reliability = new Reliability();
		const closes = [
			...before,
			...Array.from({ length: count + 1 }, (_, idx) => 100 + idx),
		];
		for (let bar = 0; bar < closes.length; bar++) {
			reliability.update(
				"v1",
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

	it("keeps the latest 100: the oldest, wrong one (101 then 100) stops counting", () => {
		expect(run(100, [101]).read("BTCUSDT")).toEqual({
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
