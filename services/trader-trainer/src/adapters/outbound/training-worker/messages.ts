import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import type { GaTelemetry } from "../../../domain/genetic-algorithm/ga-telemetry";
import type { WindowSet } from "../../../domain/genetic-algorithm/generation-types";
import type { MarketStep } from "../../../domain/genetic-algorithm/genome-fitness";
import {
	encoded,
	setEncoded,
} from "../../../domain/genetic-algorithm/rl-backend";

/** Telemetry hooks the worker forwards to the main thread, by name. */
export type TelemetryMethod = keyof GaTelemetry;

/** Worker to main thread. `result` and `error` end the session. */
export type WorkerMessage =
	| { type: "telemetry"; method: TelemetryMethod; args: unknown[] }
	| { type: "result"; result: unknown }
	| { type: "error"; message: string; stack?: string };

/** Main thread to worker: end the session after its current generation (ADR-0044). */
export interface StopMessage {
	type: "stop";
}

/**
 * Market steps as they cross the thread boundary: the features of all steps in
 * one buffer, transferred rather than cloned. `FeatureVector` is a class, a
 * structured clone would drop its methods.
 */
interface WireSteps {
	steps: Omit<MarketStep, "features">[];
	features: Float32Array;
}

export interface WireWindowSet {
	id: string;
	symbol?: string;
	train: WireSteps;
	validation: WireSteps;
	test?: WireSteps;
}

const toWire = (steps: MarketStep[]): WireSteps => {
	const rows = steps.map((step) => encoded(step.features));
	const width = rows[0]?.length ?? 0;
	const features = new Float32Array(width * steps.length);
	rows.forEach((row, idx) => {
		features.set(row, idx * width);
	});
	return { steps: steps.map(({ features: _, ...step }) => step), features };
};

const fromWire = ({ steps, features }: WireSteps): MarketStep[] => {
	const width = features.length / steps.length;
	// Completes the received objects: a copy would live next to `workerData`.
	return steps.map((step, idx) => {
		const data = features.subarray(idx * width, (idx + 1) * width);
		const vector = new FeatureVector(data);
		setEncoded(vector, data);
		return Object.assign(step, { features: vector });
	});
};

/** The buffers of `sets`, to transfer: the sender cannot read them afterwards. */
export const transferList = (sets: WireWindowSet[]) =>
	sets.flatMap((set) =>
		[set.train, set.validation, set.test].flatMap(
			(wire) => (wire?.features.buffer as ArrayBuffer | undefined) ?? []
		)
	);

export const encodeWindowSets = (sets: WindowSet[]): WireWindowSet[] =>
	sets.map((set) => ({
		id: set.id,
		symbol: set.symbol,
		train: toWire(set.train),
		validation: toWire(set.validation),
		test: set.test && toWire(set.test),
	}));

export const decodeWindowSets = (sets: WireWindowSet[]): WindowSet[] =>
	sets.map((set) => ({
		id: set.id,
		symbol: set.symbol,
		train: fromWire(set.train),
		validation: fromWire(set.validation),
		test: set.test && fromWire(set.test),
	}));
