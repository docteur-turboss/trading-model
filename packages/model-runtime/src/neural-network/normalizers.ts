import { NormalisationType } from "./type";

interface Normalizer {
	normalize(slice: { data: Float32Array; len: number }): Float32Array;
}

/** A normalizer rewriting the data in place. */
const inPlace = (apply: (data: Float32Array) => void): Normalizer => ({
	normalize({ data }) {
		apply(data);
		return data;
	},
});

function each(data: Float32Array, next: (value: number) => number): void {
	for (let i = 0; i < data.length; i++) {
		data[i] = next(data[i]);
	}
}

function sum(data: Float32Array, term: (value: number) => number): number {
	let total = 0;
	for (const value of data) {
		total += term(value);
	}
	return total;
}

const NONE = inPlace(() => undefined);

export const NORMALIZERS: Record<NormalisationType, Normalizer> = {
	[NormalisationType.DecimalScaling]: inPlace((data) => {
		let maxAbs = 0;
		for (const value of data) {
			const abs = Math.abs(value);
			if (abs > maxAbs) {
				maxAbs = abs;
			}
		}
		const denom = 10 ** Math.ceil(Math.log10(maxAbs + 1));
		each(data, (value) => value / denom);
	}),
	[NormalisationType.LogarithmicNormalization]: inPlace((data) => {
		each(data, (value) =>
			value < 0 ? -Math.log(1 - value) : Math.log(1 + value)
		);
	}),
	[NormalisationType.MinMax]: inPlace((data) => {
		let min = data[0];
		let max = data[0];
		for (const value of data) {
			if (value < min) {
				min = value;
			}
			if (value > max) {
				max = value;
			}
		}
		const range = 1 / (max - min || 1);
		each(data, (value) => (value - min) * range);
	}),
	[NormalisationType.RobustScaling]: inPlace((data) => {
		const sorted = new Float32Array(data).sort();
		const count = data.length;
		const median =
			count & 1
				? sorted[count >> 1]
				: (sorted[(count >> 1) - 1] + sorted[count >> 1]) * 0.5;
		const q1 = sorted[(count * 0.25) | 0];
		const q3 = sorted[(count * 0.75) | 0];
		const invIqr = 1 / (q3 - q1 || 1);
		each(data, (value) => (value - median) * invIqr);
	}),
	[NormalisationType.ZScore]: inPlace((data) => {
		const mean = sum(data, (value) => value) / data.length;
		const variance = sum(data, (value) => (value - mean) ** 2);
		const invStd = 1 / (Math.sqrt(variance / data.length) || 1);
		each(data, (value) => (value - mean) * invStd);
	}),
	[NormalisationType.None]: NONE,
	// Border selected nothing: kept for published genomes, replayed as None.
	[NormalisationType.Border]: NONE,
};
