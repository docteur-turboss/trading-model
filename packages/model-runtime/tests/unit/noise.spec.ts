import { describe, expect, test } from "@jest/globals";
import { sampleGaussian } from "../../src/noise";

describe("sampleGaussian", () => {
	test("is finite, and 0 with sigma=0", () => {
		expect(Number.isFinite(sampleGaussian(() => 0.5, 1))).toBe(true);
		expect(Math.abs(sampleGaussian(() => 0.5, 0))).toBe(0);
	});
});
