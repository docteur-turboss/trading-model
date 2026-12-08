import { describe, expect, it } from "@jest/globals";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import { ActivationType } from "../../../../src/domain/genetic-algorithm/genome";
import {
	computeAdjustedFitness,
	estimateComplexity,
} from "../../../../src/domain/genetic-algorithm/genome-fitness";

describe("estimateComplexity", () => {
	const baseGenome = createDefaultGenome("test");
	const estimate = (hiddenLayers: object[], rl = baseGenome.rl) =>
		estimateComplexity({
			...baseGenome,
			rl,
			network: { ...baseGenome.network, hiddenLayers },
		} as any);

	it("should compute FLOPs and penalty for a simple network", () => {
		const result = estimateComplexity(baseGenome);
		expect(result.inferenceFLOPs).toBeGreaterThan(0);
		expect(result.penalty).toBeGreaterThanOrEqual(0);
		expect(result.penalty).toBeLessThanOrEqual(1);
	});

	it.each([
		["unknown activation", [{ neurons: 20, activation: "leaky_relu" }]],
		["empty hidden layers", []],
	])("should handle %s", (_label, layers) => {
		expect(estimate(layers).inferenceFLOPs).toBeGreaterThan(0);
	});

	it("should scale penalty with complexity", () => {
		const small = estimate([{ neurons: 4, activation: ActivationType.Relu }]);
		const large = estimate([
			{ neurons: 512, activation: ActivationType.Gelu },
			{ neurons: 256, activation: "swish" },
		]);
		expect(large.penalty).toBeGreaterThan(small.penalty);
	});

	it("should account for frameSkip in effective FLOPs", () => {
		const result = estimate(baseGenome.network.hiddenLayers, {
			...baseGenome.rl,
			horizon: { ...baseGenome.rl.horizon, frameSkip: 4 as never },
		});
		expect(result.inferenceFLOPs).toBeGreaterThan(0);
	});
});

describe("computeAdjustedFitness", () => {
	it.each([
		["reduces by the penalty proportion", 100, 0.5, 0.2, 100 * (1 - 0.2 * 0.5)],
		["uses the default lambda", 100, 0.1, undefined, 100 * (1 - 0.15 * 0.1)],
		["lowers a negative fitness", -100, 0.5, 0.2, -110],
		["keeps the fitness without penalty", 100, 0, 0.5, 100],
	])("%s", (_label, fitness, penalty, lambda, expected) => {
		const complexity = { inferenceFLOPs: 1000, penalty };
		expect(computeAdjustedFitness(fitness, complexity, lambda)).toBe(expected);
	});
});
