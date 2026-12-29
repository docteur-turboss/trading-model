import { describe, expect, it } from "@jest/globals";
import type { Signal } from "@trading-model/contracts/wire/signals";
import { FeatureVector } from "../../../src/feature-vector";
import { FEATURE_DIM } from "../../../src/feature-vector-codec";
import {
	applySignalNorms,
	asOfSignalInputs,
	signalNorms,
	unfedInputs,
} from "../../../src/features/signal-features";

const HOUR = 3_600_000;
const T0 = 1_700_000_000_000;
const signal = (at: number, value: number, confidenceScore = 0.5) =>
	({
		assetId: "BTC",
		dimension: "social",
		observedAt: new Date(at).toISOString(),
		confidenceScore,
		payload: { metric: "views", value },
	}) as unknown as Signal;
const KEY = "BTC:social:views";
const age = (hours: number) => Math.log1p(hours) / Math.log1p(365 * 24);

it("unfedInputs refuses a network reading more or fewer inputs than described", () => {
	expect(unfedInputs(FEATURE_DIM + 3, FEATURE_DIM, ["A:b:c"])).toBeUndefined();
	expect(unfedInputs(FEATURE_DIM + 2, FEATURE_DIM, ["A:b:c"])).toBe(
		`${FEATURE_DIM + 2} inputs, ${FEATURE_DIM + 3} described`
	);
	expect(unfedInputs(FEATURE_DIM + 1, FEATURE_DIM)).toBeDefined();
});

describe("asOfSignalInputs (ADR-0081)", () => {
	it("never reads a later signal, and the last listed wins an equal observedAt", () => {
		const listed = [
			signal(T0, 5),
			signal(T0 + 1, 99),
			signal(T0 - HOUR, 1),
			signal(T0, 6, 0.25),
			{ ...signal(T0, 7), observedAt: "never" },
		];

		const [before, at, after, old] = asOfSignalInputs(
			new Map([[KEY, listed]]),
			["missing", KEY],
			[T0 - 2 * HOUR, T0, T0 + HOUR + 1, T0 + 2 * 365 * 24 * HOUR]
		);

		expect([...before]).toEqual([Number.NaN, 1, 0, Number.NaN, 1, 0]);
		expect([...at.slice(3)]).toEqual([6, 0, 0.25]);
		expect([...after.slice(3)]).toEqual([99, Math.fround(age(1)), 0.5]);
		expect(old[4]).toBe(1);
	});
});

describe("signal normalization", () => {
	const step = (...signals: number[]) => {
		const raw = new Float32Array(FEATURE_DIM + signals.length);
		raw.set(signals, FEATURE_DIM);
		return { features: new FeatureVector(raw) };
	};

	it("centres and scales the values on their known training values", () => {
		const train = [step(1, 0, 0, 4, 0, 0), step(5, 0, 0, Number.NaN, 0, 0)];

		const norms = signalNorms(train, ["a", "b"]);

		expect(norms).toEqual({ a: { mean: 3, std: 2 }, b: { mean: 4, std: 1 } });
		expect(signalNorms([], ["a"])).toEqual({ a: { mean: 0, std: 1 } });
		const [out] = applySignalNorms(
			[step(7, 0.5, 1, 100, 0, 0)],
			["a", "b"],
			norms
		);
		expect([...out.features.signals]).toEqual([2, 0.5, 1, 5, 0, 0]);
		const [low] = applySignalNorms(
			[step(-100, 0, 0, Number.NaN, 0, 0)],
			["a", "b"],
			norms
		);
		expect([low.features.signals[0], low.features.signals[3]]).toEqual([-5, 0]);
		expect(train[0].features.signals[0]).toBe(1);
	});
});
