import type { CandleData } from "@trading-model/contracts/market-data.types";
import type { Signal } from "@trading-model/contracts/wire/signals";
import { DAY_MS, HOUR_MS } from "@trading-model/primitives/time";
import { z } from "zod";
import { FeatureVector } from "../feature-vector";

/** Inputs per metric: value, age, confidence (ADR-0081). */
const SIGNAL_INPUTS_PER_METRIC = 3;
// 365-day year: signal age cap.
const MAX_AGE_MS = 365 * DAY_MS;
const MAX_ABS_VALUE = 5;

/** One `<subject>:<dimension>:<metric>` key (`BTC:social:pageviews`), subject = asset id, sector or area. */
export const SIGNAL_KEY_PATTERN = /^[^:,\s]+:[^:,\s]+:[^,\s]+$/;

// The wire schema sets exactly one subject; "" only keeps a malformed signal off every key.
export function signalKey(signal: Signal): string {
	const subject = signal.assetId ?? signal.sector ?? signal.area ?? "";
	return `${subject}:${signal.dimension}:${signal.payload.metric}`;
}

export function signalFieldNames(keys: readonly string[]): string[] {
	return keys.flatMap((key) =>
		["Value", "Age", "Confidence"].map((part) => `Signal${part}:${key}`)
	);
}

/**
 * Why a network cannot be fed, or undefined: the forward pass takes exactly
 * `inputDim` inputs, the `market` inputs the caller builds (`expectedInputDim`
 * for a policy, FEATURE_DIM for a sector analyst, which observes no position)
 * followed by those of the signal `keys`.
 */
export function unfedInputs(
	inputDim: number,
	market: number,
	keys: readonly string[] = []
): string | undefined {
	const dim = market + signalFieldNames(keys).length;
	return inputDim === dim ? undefined : `${inputDim} inputs, ${dim} described`;
}

/** The signals of `keys`, by key, in list order. */
export function signalsByKey(
	signals: readonly Signal[],
	keys: readonly string[]
): Map<string, Signal[]> {
	const byKey = new Map<string, Signal[]>();
	for (const signal of signals) {
		const key = signalKey(signal);
		if (keys.includes(key)) {
			const list = byKey.get(key);
			if (list) {
				list.push(signal);
			} else {
				byKey.set(key, [signal]);
			}
		}
	}
	return byKey;
}

/**
 * Raw signal inputs at each instant of `instants` (ascending): per key, the
 * newest value observed at or before the instant (as-of join, ADR-0030; the
 * last listed wins a tie), its age on a log scale in [0, 1] and its
 * confidence. Before the first value: NaN (normalised to 0 later), age 1,
 * confidence 0. Each `observedAt` is parsed once and each key sorted once.
 */
export function asOfSignalInputs(
	byKey: ReadonlyMap<string, Signal[]>,
	keys: readonly string[],
	instants: readonly number[]
): Float32Array[] {
	const outs = instants.map(
		() => new Float32Array(keys.length * SIGNAL_INPUTS_PER_METRIC)
	);
	keys.forEach((key, index) => {
		// Array.sort is stable: equal instants keep list order, so the last one wins.
		const sorted = (byKey.get(key) ?? [])
			.map((signal) => ({ signal, observed: Date.parse(signal.observedAt) }))
			.filter(({ observed }) => !Number.isNaN(observed))
			.sort((left, right) => left.observed - right.observed);
		const base = index * SIGNAL_INPUTS_PER_METRIC;
		let next = 0;
		instants.forEach((at, step) => {
			while (next < sorted.length && sorted[next].observed <= at) {
				next++;
			}
			const best = next > 0 ? sorted[next - 1] : undefined;
			const out = outs[step];
			out[base] = best ? best.signal.payload.value : Number.NaN;
			out[base + 1] = best
				? Math.min(
						1,
						Math.log1p((at - best.observed) / HOUR_MS) /
							Math.log1p(MAX_AGE_MS / HOUR_MS)
					)
				: 1;
			out[base + 2] = best ? best.signal.confidenceScore : 0;
		});
	});
	return outs;
}

export interface SignalNorm {
	mean: number;
	std: number;
}

/** Mean and deviation of each key's known values over `train` only. */
export function signalNorms(
	train: readonly { features: FeatureVector }[],
	keys: readonly string[]
): Record<string, SignalNorm> {
	const norms: Record<string, SignalNorm> = {};
	keys.forEach((key, index) => {
		const values = train
			.map((step) => step.features.signals[index * SIGNAL_INPUTS_PER_METRIC])
			.filter(Number.isFinite);
		const mean =
			values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
		const variance =
			values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
			(values.length || 1);
		norms[key] = { mean, std: Math.sqrt(variance) || 1 };
	});
	return norms;
}

/** A copy of `steps` with each value input centred and scaled by `norms`, clamped; unknown values become 0. */
export function applySignalNorms<Step extends { features: FeatureVector }>(
	steps: readonly Step[],
	keys: readonly string[],
	norms: Record<string, SignalNorm>
): Step[] {
	return steps.map((step) => {
		const features = new FeatureVector(step.features.toFloat32Array());
		keys.forEach((key, index) => {
			const at = index * SIGNAL_INPUTS_PER_METRIC;
			const { mean, std } = norms[key];
			const scaled = (features.signals[at] - mean) / std;
			features.signals[at] = Number.isFinite(scaled)
				? Math.max(-MAX_ABS_VALUE, Math.min(MAX_ABS_VALUE, scaled))
				: 0;
		});
		return { ...step, features };
	});
}

const SIGNAL_NORMS = z.record(
	z.string(),
	z.object({ mean: z.number(), std: z.number().positive() })
);

/**
 * Signal inputs of a manifest (ADR-0081 §5): keys of its `fields` in input
 * order, training statistics (`normalization.signals`) and where the session
 * read them (`features.signals`); `undefined` without signal input, or why
 * they cannot be rebuilt.
 */
export function manifestSignals({
	features,
	normalization = {},
}: {
	features?: { fields: string[]; signals?: { assetId: string; from: number } };
	normalization?: Record<string, unknown>;
}) {
	const fields = features?.fields ?? [];
	const keys = fields.flatMap((field) =>
		field.startsWith("SignalValue:") ? [field.slice("SignalValue:".length)] : []
	);
	const named = fields.filter((field) => field.startsWith("Signal"));
	if (named.join("|") !== signalFieldNames(keys).join("|")) {
		return "signals-incomplete: signal fields out of the ADR-0081 layout";
	}
	if (keys.length === 0) {
		return;
	}
	const norms = SIGNAL_NORMS.safeParse(normalization.signals).data ?? {};
	const missing = keys.find((key) => !norms[key]);
	if (missing) {
		return `signals-incomplete: no normalization of ${missing}`;
	}
	return features?.signals
		? { keys, norms, ...features.signals }
		: "signals-incomplete: no signal source";
}

/** The signal inputs of a model and the signals read for them. */
export interface SignalSeries {
	keys: readonly string[];
	norms: Record<string, SignalNorm>;
	signals: readonly Signal[];
}

/**
 * `steps` with the inputs of `series` at the close of their candle, joined
 * and normalised as the trainer does (ADR-0081 §3-4); unchanged without `series`.
 */
export function withSignalInputs<
	Step extends { timestamp: number; features: FeatureVector },
>(
	steps: Step[],
	candles: readonly Pick<CandleData, "timestamp" | "closeTimestamp">[],
	series?: SignalSeries
): Step[] {
	if (!series) {
		return steps;
	}
	const closes = new Map<number, number>(
		candles.map((candle) => [candle.timestamp, candle.closeTimestamp])
	);
	const inputs = asOfSignalInputs(
		signalsByKey(series.signals, series.keys),
		series.keys,
		steps.map((step) => closes.get(step.timestamp) ?? Number.NaN)
	);
	steps.forEach((step, idx) => {
		step.features.signals = inputs[idx];
	});
	return applySignalNorms(steps, series.keys, series.norms);
}
