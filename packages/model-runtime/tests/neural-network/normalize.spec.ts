import { describe, expect, test } from "@jest/globals";
import { NORMALIZERS } from "../../src/neural-network/normalizers";
import { NormalisationType } from "../../src/neural-network/type";

function makeSlice(values: number[]) {
	const data = new Float32Array(values);
	return { data, len: values.length };
}

const { DecimalScaling, MinMax, ZScore, RobustScaling } = NormalisationType;
const { LogarithmicNormalization } = NormalisationType;
const NaNs = [Number.NaN, Number.NaN, Number.NaN];
const z = Math.sqrt(1.5);

describe("Normalizers", () => {
	test.each(["none", "border"] as const)("%s returns data as is", (type) => {
		const slice = makeSlice([-5, 10, 20]);
		expect(NORMALIZERS[type].normalize(slice)).toBe(slice.data);
		expect([...slice.data]).toEqual([-5, 10, 20]);
	});

	test.each([
		[DecimalScaling, [100, 200, 300], [0.1, 0.2, 0.3]],
		[DecimalScaling, [300, 200, 100], [0.3, 0.2, 0.1]],
		[MinMax, [10, 20, 30], [0, 0.5, 1]],
		[MinMax, [30, 10, 20], [1, 0, 0.5]],
		[MinMax, [5, 5, 5], [0, 0, 0]],
		[MinMax, NaNs, NaNs],
		[ZScore, [1, 2, 3], [-z, 0, z]],
		[ZScore, [5, 5, 5], [0, 0, 0]],
		[RobustScaling, [5, 5, 5], [0, 0, 0]],
		[LogarithmicNormalization, [1, 10], [Math.log(2), Math.log(11)]],
		[LogarithmicNormalization, [-1], [-Math.log(2)]],
	])("%s maps %j", (type, input, expected) => {
		const slice = makeSlice(input);
		const result = NORMALIZERS[type].normalize(slice);
		expect([...result]).toEqual(expected.map(Math.fround));
	});

	test("robust scaling divides by the IQR", () => {
		const slice = makeSlice([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		const result = NORMALIZERS[RobustScaling].normalize(slice);
		expect(result[4]).toBeCloseTo((5 - 5.5) / (8 - 3), 3);
	});
});
