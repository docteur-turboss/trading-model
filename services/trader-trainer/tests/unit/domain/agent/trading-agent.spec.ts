import { beforeEach, describe, expect, it } from "@jest/globals";
import {
	ActivationType,
	ConnectionType,
	ExperienceKind,
	InitialisationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import {
	Cash,
	Percentage,
	Price,
	Volume,
} from "@trading-model/primitives/primitives";
import type { TradingAgentConfig } from "../../../../src/domain/agent/trading-agent";
import { TradingAgent } from "../../../../src/domain/agent/trading-agent";

function makeConfig(
	overrides?: Partial<TradingAgentConfig>
): TradingAgentConfig {
	return {
		nnConfig: {
			// 4 market features + the agent state (exposure)
			neuronsByLayer: [5 as PositiveInt, 6 as PositiveInt, 3 as PositiveInt],
			activationType: [ActivationType.Relu, ActivationType.Sigmoid],
			initialisationType: InitialisationType.Zeros,
			normalisationType: NormalisationType.None,
			connectionType: ConnectionType.FullyConnected,
			learningRate: 0.01 as Percentage,
			poolMaxSize: 100 as PositiveInt,
		},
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
		it("should expose getWeights returning a Float32Array", () => {
			const weights = agent.getWeights();
			expect(weights).toBeInstanceOf(Float32Array);
			expect(weights.length).toBeGreaterThan(0);
		});

		it("should expose forwardPass returning output", () => {
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const result = agent.forwardPass(input);
			expect(result).toHaveProperty("output");
			expect(result.output).toBeInstanceOf(Float32Array);
			expect(result.output.length).toBe(3);
		});

		it("should initialise wallet with given cash and price", () => {
			expect(agent.wallet.getCash()).toBe(1000);
			expect(agent.wallet.getPrice()).toBe(100);
		});

		it("should initialise epsilon from stateManagerCfg", () => {
			const epsilonAgent = new TradingAgent(
				makeConfig({
					stateManagerCfg: {
						epsilonStart: 1.0,
						epsilonMin: 0.01,
						epsilonDecay: 0.995,
					},
				})
			);
			expect(epsilonAgent.state.getEpsilon()).toBe(1.0);
		});

		it("should use default state config when not provided", () => {
			const a = new TradingAgent({
				nnConfig: makeConfig().nnConfig,
				wallet: makeConfig().wallet,
			} as TradingAgentConfig);
			expect(a.state.getEpsilon()).toBe(1.0);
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
		it("should not train before the buffer holds a full batch", () => {
			const before = agent.getWeights().slice();
			agent.remember(transition());

			expect(agent.replay(2, 0.99)).toBe(0);
			expect(agent.getWeights()).toEqual(before);
		});

		it("should train on a sampled batch once the buffer holds one", () => {
			const before = agent.getWeights().slice();
			agent.remember(transition());
			agent.remember(transition());

			expect(agent.replay(2, 0.99)).toBe(2);
			expect(agent.getWeights()).not.toEqual(before);
		});
	});
});
