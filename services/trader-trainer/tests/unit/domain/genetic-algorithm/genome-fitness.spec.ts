import { describe, expect, it } from "@jest/globals";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import { ActivationType } from "../../../../src/domain/genetic-algorithm/genome";
import {
	computeAdjustedFitness,
	estimateComplexity,
} from "../../../../src/domain/genetic-algorithm/genome-fitness";

describe("estimateComplexity", () => {
	const baseGenome = createDefaultGenome("test");
	const estimate = (hiddenLayers: object[]) =>
		estimateComplexity({
			...baseGenome,
			network: { ...baseGenome.network, hiddenLayers },
		} as any);

	it("should scale penalty with complexity, any activation", () => {
		const unknown = estimate([{ neurons: 20, activation: "leaky_relu" }]);
		expect(unknown.inferenceFLOPs).toBeGreaterThan(0);
		const small = estimate([{ neurons: 4, activation: ActivationType.Relu }]);
		const large = estimate([
			{ neurons: 512, activation: ActivationType.Gelu },
			{ neurons: 256, activation: "swish" },
		]);
		expect(large.penalty).toBeGreaterThan(small.penalty);
		expect(large.penalty).toBeLessThanOrEqual(1);
	});
});

describe("computeAdjustedFitness", () => {
	it.each([
		["reduces by the penalty proportion", 100, 0.5, 0.2, 100 * (1 - 0.2 * 0.5)],
		["uses the default lambda", 100, 0.1, undefined, 100 * (1 - 0.15 * 0.1)],
		["lowers a negative fitness", -100, 0.5, 0.2, -110],
	])("%s", (_label, fitness, penalty, lambda, expected) => {
		const complexity = { inferenceFLOPs: 1000, penalty };
		expect(computeAdjustedFitness(fitness, complexity, lambda)).toBe(expected);
	});
});
