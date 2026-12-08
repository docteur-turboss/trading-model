import type { BrandedNumber } from "./branded-utils";
import { createNumberBrand } from "./branded-utils";

export type DurationMs = BrandedNumber<"DurationMs">;
export const DurationMs = {
	...createNumberBrand("DurationMs", { min: 0 }),
	zero: (): DurationMs => 0 as DurationMs,
};

export type SequenceNumber = BrandedNumber<"SequenceNumber">;
export const SequenceNumber = createNumberBrand("SequenceNumber", {
	integer: true,
	min: 0,
});
