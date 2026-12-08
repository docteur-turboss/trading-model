import { describe, expect, it } from "@jest/globals";
import { FitnessType } from "../../../../src/domain/genetic-algorithm/genome-control";
import { effectiveFitnessType } from "../../../../src/domain/training-settings";

describe("FEATURE_RISK_ADJUSTED_FITNESS", () => {
	it.each([
		[undefined, FitnessType.Sharpe],
		[true, FitnessType.Sharpe],
		[false, FitnessType.TotalPnl],
	])("flag %s: %s", (flag, expected) => {
		expect(
			effectiveFitnessType({
				TRAINER_FITNESS_TYPE: FitnessType.Sharpe,
				FEATURE_RISK_ADJUSTED_FITNESS: flag,
			})
		).toBe(expected);
	});
});
