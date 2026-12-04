import { describe, expect, it } from "@jest/globals";
import {
	Cash,
	Percentage,
	Price,
	Volume,
} from "@trading-model/primitives/primitives";
import { ActionMapper, actionLabels } from "../../src/agent/action-mapper";
import {
	applyInputMask,
	crossoverInputMask,
	mutateInputMask,
} from "../../src/agent/input-mask";
import {
	TradingAgent,
	type TradingAgentConfig,
} from "../../src/agent/trading-agent";
import { FEATURE_DIM } from "../../src/feature-vector-codec";

const rolls =
	(...values: number[]) =>
	() =>
		values.shift() ?? Number.NaN;

describe("ActionMapper", () => {
	it.each([
		[[0.8, 0.1, 0.1], "sell", 5, 0],
		[[0.1, 0.8, 0.1], "hold", 0, 1],
		[[0.1, 0.1, 0.8], "buy", 5, 2],
		[[0.5, 0.5, 0.5], "sell", 5, 0],
	])("maps Q-values %j to %s", (q, action, amount, outputIndex) => {
		const mapped = new ActionMapper({ tradeAmount: Volume.of(5) }).map(
			Float32Array.from(q)
		);

		expect(mapped).toMatchObject({ action, amount, outputIndex });
	});

	it("throws on non-finite Q-values instead of selling", () => {
		const output = Float32Array.of(0.1, Number.NaN, 0.1);

		expect(() => new ActionMapper().map(output)).toThrow("not finite");
	});

	it("explores below epsilon only", () => {
		const q = Float32Array.of(1, 0, 0);

		expect(new ActionMapper({ rng: rolls(0.1, 0.9) }).map(q, 0.5).action).toBe(
			"buy"
		);
		expect(new ActionMapper({ rng: rolls(0.5) }).map(q, 0.5).action).toBe(
			"sell"
		);
	});

	it("labels the units in order", () => {
		expect(actionLabels("sell_hold_buy")).toEqual(["sell", "hold", "buy"]);
		expect(actionLabels("sized_50_100")).toEqual([
			"sell_100",
			"sell_50",
			"hold",
			"buy_50",
			"buy_100",
		]);
	});
});

describe("input mask (ADR-0082)", () => {
	// candle: 0-8 and 17; window: 9-16; then 3 inputs per signal key
	const input = new Float32Array(FEATURE_DIM + 6).fill(1);
	const kept = (mask: boolean[]) =>
		[...applyInputMask(input, mask).entries()]
			.filter(([, value]) => value === 1)
			.map(([index]) => index);

	it.each([
		[0, [0, 1, 2, 3, 4, 5, 6, 7, 8, 17]],
		[1, [9, 10, 11, 12, 13, 14, 15, 16]],
		[2, [18, 19, 20]],
		[3, [21, 22, 23]],
	])("group %i covers its inputs only", (group, indices) => {
		expect(kept([0, 1, 2, 3].map((g) => g === group))).toEqual(indices);
	});

	it("crossover takes the left gene below 0.5, else the right one", () => {
		expect(
			crossoverInputMask([true, true], [false, false], rolls(0.49, 0.5))
		).toEqual([true, false]);
	});

	it("mutation flips below its rate and never leaves every group off", () => {
		expect(mutateInputMask([true, true], rolls(0.049, 0.05))).toEqual([
			false,
			true,
		]);
		expect(mutateInputMask([true, false], rolls(0, 0.9))).toEqual([
			true,
			false,
		]);
	});
});

describe("TradingAgent", () => {
	/** Agent whose network always picks the unit `pick.unit`. */
	function make(cfg: Partial<TradingAgentConfig> = {}, units = 3) {
		const pick = { unit: units - 1 };
		const agent = new TradingAgent(
			{
				wallet: {
					initialCash: Cash.of(1000),
					initialPrice: Price.of(100),
					feeRate: Percentage.zero(),
					executionCostRate: Percentage.zero(),
					maxExposureFraction: 0.5,
				},
				stateManagerCfg: { epsilonStart: 0, epsilonMin: 0 },
				...cfg,
			},
			{
				forward: () => ({
					output: Float32Array.from({ length: units }, (_, i) =>
						Number(i === pick.unit)
					),
				}),
			}
		);
		const step = (unit: number, price = 100) => {
			pick.unit = unit;
			return agent.step(Float32Array.of(0.5), Price.of(price));
		};
		return { agent, step, position: () => Number(agent.wallet.getPosition()) };
	}

	it("shows its exposure and rewards the PnL change of the previous decision", () => {
		const { step } = make();

		expect(step(2)).toMatchObject({
			reward: 0,
			state: Float32Array.of(0.5, -1),
		});
		const second = step(2, 110);
		expect(second.reward).toBe(10);
		// 110 held out of 1010
		expect(second.state[1]).toBeCloseTo((2 * 110) / 1010 - 1, 6);
		expect(step(1, 120).reward).toBe(20);
	});

	it("sizes tradeFraction in cash at the current price, a sale capped at the position", () => {
		const { step, position } = make({ tradeFraction: 0.1 });

		step(2, 50);
		expect(position()).toBe(2);
		expect(step(1, 50).action).toBe("none");
		step(0, 100);
		expect(position()).toBe(1);
		step(0, 40);
		expect(position()).toBe(0);
	});

	it("sizes a share of the room left under the exposure cap, or of the position", () => {
		const { step, position } = make({ actionSet: "sized_50_100" }, 5);

		step(3);
		expect(position()).toBe(2.5);
		step(3);
		expect(position()).toBe(3.75);
		step(1);
		expect(position()).toBe(1.875);
	});

	it("resetEpisode restores the wallet, epsilon and the reward baseline", () => {
		const { agent, step, position } = make({
			stateManagerCfg: { epsilonStart: 0.5, epsilonDecay: 0.5 },
			rng: () => 0.9,
		});
		step(2);
		expect(agent.state.getEpsilon()).toBe(0.25);

		agent.resetEpisode();

		expect(position()).toBe(0);
		expect(agent.state.getEpsilon()).toBe(0.5);
		expect(step(1, 150).reward).toBe(0);
	});
});
