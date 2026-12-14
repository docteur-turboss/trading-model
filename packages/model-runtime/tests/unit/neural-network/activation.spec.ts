import { describe, expect, test } from "@jest/globals";
import { ACTIVATIONS } from "../../../src/neural-network/activation";

describe("Activation Functions", () => {
	test.each([
		["linear", -3.5, -3.5],
		["tanh", 0, 0],
		["relu", -5, 0],
		["relu", 5, 5],
		["leakyReLu", 5, 5],
		["elu", 5, 5],
	] as const)("%s(%p) is exactly %p", (name, x, expected) => {
		expect(ACTIVATIONS[name].fn(x)).toBe(expected);
	});

	test.each([
		["sigmoid", 0, 0.5, 5],
		["sigmoid", 10, 1, 4],
		["sigmoid", -10, 0, 4],
		["tanh", 10, 1, 4],
		["leakyReLu", -5, -0.05, 5],
		["elu", -1, 0.01 * (Math.exp(-1) - 1), 5],
		["gelu", 0, 0, 1],
	] as const)("%s(%p) is close to %p", (name, x, expected, digits) => {
		expect(ACTIVATIONS[name].fn(x)).toBeCloseTo(expected, digits);
	});

	// derivative(a = activation, z = pre-activation)
	test.each([
		["linear", 7, -2, 1],
		["relu", 5, 3, 1],
		["relu", 0, -3, 0],
		["leakyReLu", 5, 3, 1],
		["leakyReLu", 0, -3, 0.01],
		["elu", 5, 2, 1],
	] as const)("%s'(%p, %p) is exactly %p", (name, a, z, expected) => {
		expect(ACTIVATIONS[name].derivative(a, z)).toBe(expected);
	});

	test.each([
		["sigmoid", 0.5, 0, 0.25],
		["tanh", 0.5, 0, 0.75],
		["elu", 0, -1, 0.01 * Math.exp(-1)],
	] as const)("%s'(%p, %p) is close to %p", (name, a, z, expected) => {
		expect(ACTIVATIONS[name].derivative(a, z)).toBeCloseTo(expected, 5);
	});

	test.each(["gelu", "mish"] as const)("%s stays finite", (name) => {
		const { fn, derivative } = ACTIVATIONS[name];
		for (const value of [fn(1), fn(-1), derivative(1, 1)]) {
			expect(Number.isFinite(value)).toBe(true);
		}
	});
});
