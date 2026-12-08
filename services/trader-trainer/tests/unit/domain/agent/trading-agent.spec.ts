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

	it("should reject a network without input and output layers", () => {
		const nnConfig = makeNnConfig({ neuronsByLayer: [5] as PositiveInt[] });

		expect(() => new TradingAgent(makeConfig({ nnConfig }))).toThrow(
			/at least 2 entries/
		);
	});

	it("should set every parameter of its network", () => {
		agent.setWeights(new Float32Array(agent.parameterCount()).fill(1));

		expect(agent.getWeights().every((w) => w === 1)).toBe(true);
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
