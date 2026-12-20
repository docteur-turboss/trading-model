import { describe, expect, it } from "@jest/globals";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { SESSION_SETTINGS, splitTrainValidation } from "../../scripts/common";
import { marketSteps } from "../../scripts/mt4-walk-forward";
import { runGroup } from "../../scripts/shared-trunk-bench";

describe("shared-trunk-bench encoders variant", () => {
	it("trains the group with encoder genes and scores each symbol", async () => {
		const sets = ["BTCUSDT", "ETHUSDT"].map((symbol) => {
			const klines = Array.from({ length: 400 }, (_, i) => {
				const p = 100 + i + 5 * Math.sin(i / 5);
				return [
					i * 3_600_000,
					p,
					p + 1,
					p - 1,
					p + 0.5,
					10,
					(i + 1) * 3_600_000 - 1,
				];
			});
			const steps = marketSteps(TradingSymbol.of(symbol), klines);
			return {
				id: symbol,
				symbol,
				...splitTrainValidation(steps.slice(0, -100)),
				test: steps.slice(-100),
			};
		});
		const result = await runGroup(sets, {
			...SESSION_SETTINGS,
			generations: 1,
			populationSize: 4,
			episodesPerIndividual: 1,
			encoderGenes: true,
		});
		expect(result.fitness).toHaveLength(2);
		expect(result.fitness.every(Number.isFinite)).toBe(true);
		expect(result.admissible).toHaveLength(2);
	}, 120_000);
});
