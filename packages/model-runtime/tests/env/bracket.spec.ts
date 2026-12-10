import { describe, expect, it } from "@jest/globals";
import type { Price } from "@trading-model/primitives/primitives";
import { TradingAgent } from "../../src/agent/trading-agent";
import {
	bracketLevels,
	bracketQuantity,
	minStopFraction,
} from "../../src/env/bracket";

const wallet = {
	initialCash: 10_000,
	initialPrice: 100,
	feeRate: 0,
	executionCostRate: 0,
} as never;
const buyer = () =>
	new TradingAgent(
		{
			wallet,
			bracketExits: true,
			stopFraction: 0.05,
			stateManagerCfg: { epsilonStart: 0 },
		},
		{ forward: () => ({ output: Float32Array.of(0, 0, 1) }) }
	);

describe("bracket exits (ADR-0096)", () => {
	it("floors the stop at 0.25 % / 10 % = 2.5 %", () => {
		expect(minStopFraction(0.1)).toBeCloseTo(0.025);
	});
	it("puts the target at twice the stop distance", () => {
		const { stop, target } = bracketLevels(100, 0.05);
		expect([stop, target]).toEqual([95, 110]);
	});
	it("sizes on 0.25 % of capital / stop distance", () => {
		// 25 / (100 × 5 %) = 5 units
		expect(bracketQuantity(10_000, 100, 0.05, 0)).toBeCloseTo(5);
	});
	it("caps open risk at 1 % of capital", () => {
		// 80 of the 100 risk is open: only 20 left, not 25
		expect(bracketQuantity(10_000, 100, 0.05, 80)).toBeCloseTo(4);
		expect(bracketQuantity(10_000, 100, 0.05, 100)).toBe(0);
	});
	it("sells at the stop, or at the target, when the bar reaches it", () => {
		for (const [bar, exit] of [
			[{ high: 101, low: 94 }, 95],
			[{ high: 111, low: 99 }, 110],
			[{ high: 111, low: 94 }, 95],
		] as const) {
			const agent = buyer();
			agent.step(new Float32Array(20), 100 as Price, 100 as Price);
			expect(Number(agent.wallet.getPosition())).toBeGreaterThan(0);
			agent.onBar(bar);
			expect(Number(agent.wallet.getPosition())).toBe(0);
			expect(Number(agent.wallet.getCash())).toBeCloseTo(
				10_000 + (exit - 100) * 5
			);
		}
	});
});
