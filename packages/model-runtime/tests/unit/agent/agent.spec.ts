import { describe, expect, it } from "@jest/globals";
import {
	Cash,
	Percentage,
	Price,
	Volume,
} from "@trading-model/primitives/primitives";
import { ActionMapper, actionLabels } from "../../../src/agent/action-mapper";
import {
	applyInputMask,
	crossoverInputMask,
	mutateInputMask,
} from "../../../src/agent/input-mask";
import {
	TradingAgent,
	type TradingAgentConfig,
} from "../../../src/agent/trading-agent";
import { FEATURE_DIM } from "../../../src/feature-vector-codec";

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
		expect(actionLabels("sized_25_50_100")).toHaveLength(7);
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
		// every group drawn off: the left parent is kept
		expect(
			crossoverInputMask([true, false], [false, true], rolls(0.9, 0.1))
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

// Private state: epsilon has no production reader.
const epsilonOf = (agent: object) => (agent as { _epsilon: number })._epsilon;

describe("TradingAgent", () => {
	/** Agent whose network always picks the unit `pick.unit`. */
	function make(cfg: Partial<TradingAgentConfig> = {}, units = 3) {
		const pick = { unit: units - 1 };
		const agent = new TradingAgent(
			{
				wallet: {
					initialCash: Cash.of(1000),
					initialPrice: Price.of(100),
					feeRate: Percentage.of(0),
					executionCostRate: Percentage.of(0),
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
		const step = (unit: number, price = 100, fill?: number) => {
			pick.unit = unit;
			return agent.step(
				Float32Array.of(0.5),
				Price.of(price),
				fill === undefined ? undefined : Price.of(fill)
			);
		};
		return { agent, step, position: () => Number(agent.wallet.getPosition()) };
	}
	const sized = () => make({ actionSet: "sized_50_100" }, 5);

	it("hands each step its previous pass to reuse, never forwardPass", () => {
		const seen: unknown[] = [];
		const agent = new TradingAgent(
			{
				wallet: {
					initialCash: Cash.of(1000),
					initialPrice: Price.of(100),
					feeRate: Percentage.of(0),
					executionCostRate: Percentage.of(0),
				},
				stateManagerCfg: { epsilonStart: 0, epsilonMin: 0 },
			},
			{
				forward: (_input, reuse) => {
					seen.push(reuse);
					return { output: Float32Array.of(1, 0, 0) };
				},
			}
		);
		agent.step(Float32Array.of(0.5));
		agent.step(Float32Array.of(0.5));
		agent.forwardPass(Float32Array.of(0.5));

		expect(seen[0]).toBeUndefined();
		expect(seen[1]).toBeDefined();
		expect(seen[2]).toBeUndefined();
	});

	it("shows its exposure and rewards the PnL change of the previous decision", () => {
		const { step } = make();

		expect(step(2)).toMatchObject({
			action: "buy",
			actionIndex: 2,
			reward: 0,
			state: Float32Array.of(0.5, -1),
		});
		const second = step(2, 110);
		expect(second.reward).toBe(10);
		// 110 held out of 1010
		expect(second.state[1]).toBeCloseTo((2 * 110) / 1010 - 1, 6);
		expect(step(1, 120).reward).toBe(20);
	});

	it("marks the wallet only when a price is given, and fills at fillPrice", () => {
		const { agent, step } = make();

		agent.step(Float32Array.of(0.5));
		expect(agent.wallet.getPrice()).toBe(100);
		step(2, 105, 104);
		expect(
			agent.wallet.getValuation() - agent.wallet.getPosition() * 105
		).toBeCloseTo(1000 - 100 - 104, 8);
		expect(agent.wallet.getPrice()).toBe(105);
	});

	it("records the explored action, not the greedy one", () => {
		const { step } = make({
			stateManagerCfg: { epsilonStart: 1, epsilonMin: 1 },
			rng: rolls(0, 0.9),
		});

		expect(step(0).actionIndex).toBe(2);
	});

	it("feeds a constant instead of the exposure when the position is hidden", () => {
		const { step, position } = make({ observePosition: false });

		step(2);

		expect(position()).toBe(1);
		expect(step(1).state[1]).toBe(-1);
	});

	it("sizes tradeFraction in cash at the current price, a sale capped at the position", () => {
		const { step, position } = make({ tradeFraction: 0.1 });

		step(2, 50);
		expect(position()).toBe(2);
		expect(step(1, 50).action).toBe("none");
		step(0, 100);
		expect(position()).toBe(1);
		expect(step(0, 40).action).toBe("sell");
		expect(position()).toBe(0);
		// one unit costs more than the cash
		step(2, 77_000);
		expect(position()).toBeCloseTo(100 / 77_000, 8);
	});

	it("sizes a share of the room left under the exposure cap, or of the position", () => {
		const { step, position } = sized();

		step(3);
		expect(position()).toBe(2.5);
		step(3);
		expect(position()).toBe(3.75);
		step(1);
		expect(position()).toBe(1.875);
	});

	it("never buys past the exposure cap, nor sells what it does not hold", () => {
		const { step, position } = sized();

		expect(step(0).action).toBe("none");
		step(4);
		step(4);
		expect(position()).toBe(5);
	});

	it("sizes a partial buy on the marked close, not the fill", () => {
		const filledAt = (fill: number) => {
			const { step, position } = sized();
			step(3, 100, fill);
			return position();
		};

		expect(filledAt(90)).toBe(filledAt(99));
	});

	it.each([
		[{}, 0.995, 0.01],
		[{ epsilonStart: 0.5, epsilonMin: 0.4, epsilonDecay: 0.5 }, 0.4, 0.4],
	])("decays epsilon %j per step down to its floor", (cfg, first, floor) => {
		const { agent, step } = make({ stateManagerCfg: cfg, rng: () => 0.9 });
		step(1);
		expect(epsilonOf(agent)).toBeCloseTo(first, 10);
		for (let i = 0; i < 2000; i++) {
			step(1);
		}
		expect(epsilonOf(agent)).toBe(floor);
	});

	it("resetEpisode restores the wallet, epsilon and the reward baseline", () => {
		const { agent, step, position } = make({
			stateManagerCfg: { epsilonStart: 0.5, epsilonDecay: 0.5 },
			rng: () => 0.9,
		});
		step(2);
		expect(epsilonOf(agent)).toBe(0.25);

		agent.resetEpisode();

		expect(position()).toBe(0);
		expect(agent.wallet.getValuation()).toBe(1000);
		expect(epsilonOf(agent)).toBe(0.5);
		expect(step(1, 150).reward).toBe(0);
	});
});
