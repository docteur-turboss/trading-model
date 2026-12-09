import type { BrandedNumber } from "./branded-utils";
import { createAmountBrand, createNumberBrand } from "./branded-utils";

export type Fitness = BrandedNumber<"Fitness">;
export const Fitness = createNumberBrand<"Fitness">("Fitness");

export type DecimalPrecision = BrandedNumber<"DecimalPrecision">;
export const DecimalPrecision = {
	...createNumberBrand<"DecimalPrecision">("DecimalPrecision", {
		integer: true,
		min: 0,
		max: 15,
		message: (value) =>
			`DecimalPrecision must be an integer in [0, 15], got ${value}`,
	}),

	round(value: number, decimals: DecimalPrecision): number {
		const factor = 10 ** decimals;
		return Math.round(value * factor) / factor;
	},
};

export type Price = BrandedNumber<"Price">;
export const Price = createAmountBrand("Price");

export type Volume = BrandedNumber<"Volume">;
export const Volume = createAmountBrand("Volume");

export type Cash = BrandedNumber<"Cash">;
export const Cash = {
	...createAmountBrand("Cash"),

	round(value: Cash, decimals: DecimalPrecision): Cash {
		return DecimalPrecision.round(value, decimals) as Cash;
	},
};

/** An integer count that may legitimately be 0 (e.g. the trades of a quiet candle). */
export type NonNegativeInt = BrandedNumber<"NonNegativeInt">;
export const NonNegativeInt = createNumberBrand<"NonNegativeInt">(
	"NonNegativeInt",
	{ integer: true, min: 0 }
);

export type PositiveInt = BrandedNumber<"PositiveInt">;
export const PositiveInt = createNumberBrand<"PositiveInt">("PositiveInt", {
	integer: true,
	min: 1,
});

export type Port = BrandedNumber<"Port">;
export const Port = createNumberBrand<"Port">("Port", {
	integer: true,
	min: 0,
	max: 65535,
});

export type Percentage = BrandedNumber<"Percentage">;
export const Percentage = {
	...createNumberBrand<"Percentage">("Percentage", { finite: true }),
	zero: (): Percentage => 0 as Percentage,
};

export type Probability = BrandedNumber<"Probability">;
export const Probability = createNumberBrand<"Probability">("Probability", {
	finite: true,
	min: 0,
	max: 1,
});

export type Ratio = BrandedNumber<"Ratio">;
export const Ratio = createNumberBrand<"Ratio">("Ratio", { finite: true });

export type Reward = BrandedNumber<"Reward">;
export const Reward = createNumberBrand<"Reward">("Reward", { finite: true });

export type SharpeRatio = BrandedNumber<"SharpeRatio">;
export const SharpeRatio = createNumberBrand<"SharpeRatio">("SharpeRatio", {
	finite: true,
});

export type UnixTimestamp = BrandedNumber<"UnixTimestamp">;
export const UnixTimestamp = {
	...createNumberBrand<"UnixTimestamp">("UnixTimestamp", {
		finite: true,
		min: 0,
	}),
	now: (): UnixTimestamp => Date.now() as UnixTimestamp,
	add: (value: UnixTimestamp, ms: number): UnixTimestamp =>
		(value + ms) as UnixTimestamp,
};

export type DurationMs = BrandedNumber<"DurationMs">;
export const DurationMs = createNumberBrand("DurationMs", { min: 0 });

export type SequenceNumber = BrandedNumber<"SequenceNumber">;
export const SequenceNumber = createNumberBrand("SequenceNumber", {
	integer: true,
	min: 0,
});

export type Limit = number & { readonly brand: "Limit" };

export const Limit = {
	of(value: number, maxLimit: number): Limit {
		return Math.min(maxLimit, Math.max(1, Math.round(value))) as Limit;
	},
};
