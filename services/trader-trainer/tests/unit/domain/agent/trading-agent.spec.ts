import { beforeEach, describe, expect, it } from "@jest/globals";
import { ExperienceKind } from "@trading-model/model-runtime/neural-network/type";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import {
	Cash,
	Percentage,
	Price,
	Volume,
} from "@trading-model/primitives/primitives";
import type { TradingAgentConfig } from "../../../../src/domain/agent/trading-agent";
import { TradingAgent } from "../../../../src/domain/agent/trading-agent";
import { makeNnConfig } from "../../../support/nn-config";

function makeConfig(
	overrides?: Partial<TradingAgentConfig>
): TradingAgentConfig {
	return {
		nnConfig: makeNnConfig({
			// 4 market features + the agent state (exposure)
			neuronsByLayer: [5, 6, 3] as PositiveInt[],
			learningRate: 0.01 as Percentage,
			poolMaxSize: 100 as PositiveInt,
		}),
		wallet: {
			initialCash: Cash.of(1000),
			initialPrice: Price.of(100),
			feeRate: Percentage.zero(),
			executionCostRate: Percentage.zero(),
			maxExposureFraction: 0.3,
		},
		tradeAmount: Volume.of(1),
		stateManagerCfg: {
			epsilonStart: 0,
			epsilonMin: 0,
			epsilonDecay: 0.995,
		},
		...overrides,
	};
}

function transition() {
	return {
		kind: ExperienceKind.QLearning as const,
		input: new Float32Array([0.5, -0.3, 0.1, 0.8, -1]),
		output: new Float32Array(0),
		reward: 1 as never,
		nextState: new Float32Array([0.1, 0.2, 0.3, 0.9, -1]),
		done: false,
		action: 2,
	};
}

describe("TradingAgent", () => {
	let agent: TradingAgent;

	beforeEach(() => {
		agent = new TradingAgent(makeConfig());
	});

	describe("constructor", () => {
		it("should expose forwardPass returning output", () => {
			const { output } = agent.forwardPass(
				new Float32Array([0.5, -0.3, 0.1, 0.8])
			);
			expect(output).toBeInstanceOf(Float32Array);
			expect(output.length).toBe(3);
		});

		it("should initialise wallet with given cash and price", () => {
			expect(agent.wallet.getCash()).toBe(1000);
			expect(agent.wallet.getPrice()).toBe(100);
		});

		it.each([
			[
				"from stateManagerCfg",
				{ epsilonStart: 0.7, epsilonMin: 0.01, epsilonDecay: 0.995 },
				0.7,
			],
			["from the default state config", undefined, 1.0],
		])("should initialise epsilon %s", (_source, stateManagerCfg, epsilon) => {
			const a = new TradingAgent(makeConfig({ stateManagerCfg }));
			expect(a.state.getEpsilon()).toBe(epsilon);
		});
	});

	describe("step", () => {
		it("should execute a buy action when discrete output has highest value at index 2", () => {
			const buf = new Float32Array(agent.parameterCount());
			// 5 inputs x 6 hidden weights, then the 6 hidden biases
			for (let idx = 30; idx < 36; idx++) {
				buf[idx] = 1;
			}
			// then 6 x 3 output weights, then the 3 output biases
			buf[54] = -5;
			buf[55] = -5;
			buf[56] = 5;
			agent.setWeights(buf);

			const result = agent.step(
				new Float32Array([0.5, -0.3, 0.1, 0.8]),
				Price.of(105)
			);

			expect(result.action).toBe("buy");
		});
	});

	describe("resetEpisode", () => {
		it("should clear the replay buffer", () => {
			agent.remember(transition());

			agent.resetEpisode();

			expect(agent.replay(1, 0.9)).toBe(0);
		});
	});

	describe("replay", () => {
		it.each([
			{ stored: 1, trained: 0 },
			{ stored: 2, trained: 2 },
		])(
			"should train on $trained samples of a 2-batch with $stored stored",
			({ stored, trained }) => {
				const before = agent.getWeights().slice();
				for (let i = 0; i < stored; i++) {
					agent.remember(transition());
				}

				expect(agent.replay(2, 0.99)).toBe(trained);
				expect(agent.getWeights().some((w, i) => w !== before[i])).toBe(
					trained > 0
				);
			}
		);
	});
});
