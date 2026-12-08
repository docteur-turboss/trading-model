import { describe, expect, it } from "@jest/globals";
import { FeedForwardEngine } from "@trading-model/model-runtime/neural-network/feed-forward-engine";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import {
	BackpropEngine,
	mseGradient,
	mseLoss,
} from "../../../../src/domain/neural-network/backprop-engine";
import { NeuralNetworkBuilder } from "../../../../src/domain/neural-network/neural-network-builder";
import type { NnTrainingDeps } from "../../../../src/domain/neural-network/nn-training-deps";

interface Net {
	deps: NnTrainingDeps;
	forward: FeedForwardEngine;
	backprop: BackpropEngine;
}

function buildNet(
	neuronsByLayer: number[],
	activationType: ActivationType[],
	options: {
		learningRate?: number;
		gradientClipNorm?: number;
		connectionType?: ConnectionType;
	} = {}
): Net {
	const deps = NeuralNetworkBuilder.build({
		neuronsByLayer: neuronsByLayer as PositiveInt[],
		activationType,
		initialisationType: InitialisationType.Xavier,
		biasInitialisationType: InitialisationType.Xavier,
		normalisationType: NormalisationType.None,
		connectionType: options.connectionType,
		learningRate: (options.learningRate ?? 0) as never,
		gradientClipNorm: options.gradientClipNorm ?? 0,
		rng: makePRNG(11),
	});
	return {
		deps,
		forward: new FeedForwardEngine(deps.config, deps.layers),
		backprop: new BackpropEngine(deps),
	};
}

function lossAt(net: Net, input: Float32Array, target: Float32Array): number {
	return net.backprop.computeLoss(net.forward.forward(input).output, target);
}

function backpropOnce(
	net: Net,
	input: Float32Array,
	target: Float32Array
): void {
	net.backprop.backprop(net.forward.forward(input), target);
}

function expectCloseArray(actual: ArrayLike<number>, expected: number[]): void {
	expect(Array.from(actual)).toEqual(
		expected.map((value) => expect.closeTo(value, 5))
	);
}

/**
 * 2 → 2 (sigmoid) → 1 (linear), MSE, x = [1, 2], t = 1.
 *   z₀ = W₀x + b₀ = [0.5, −0.4]          h = σ(z₀) = [0.62245933, 0.40131234]
 *   y  = W₁h + b₁ = 0.27044226            ∂L/∂y = 2(y − t) = −1.45911548
 *   δ₁ = ∂L/∂y · 1                        (linear output)
 *   δ₀ = δ₁ · W₁ ⊙ h(1 − h) = [−0.17144878, 0.21034090]
 *   ∂L/∂W = δ ⊗ input,  ∂L/∂b = δ
 */
const TINY_PARAMS = [
	{ weights: [0.1, 0.2, 0.3, -0.4], bias: [0, 0.1] },
	{ weights: [0.5, -0.6], bias: [0.2] },
];
const TINY_INPUT = new Float32Array([1, 2]);
const TINY_TARGET = new Float32Array([1]);

function backpropTinyNet(
	options: { learningRate?: number; gradientClipNorm?: number } = {},
	passes = 1
) {
	const net = buildNet(
		[2, 2, 1],
		[ActivationType.Sigmoid, ActivationType.Linear],
		options
	);
	TINY_PARAMS.forEach((layer, idx) => {
		net.deps.layers[idx].weights.set(layer.weights);
		net.deps.layers[idx].bias.set(layer.bias);
	});
	for (let pass = 0; pass < passes; pass++) {
		backpropOnce(net, TINY_INPUT, TINY_TARGET);
	}
	return net.deps.layers;
}

// Captured before the backprop classes were folded into functions.
const FROZEN = [
	[
		[
			0.02134462259709835, 0.033319711685180664, 0.21567684412002563,
			0.16852140426635742, 0.6279916763305664, 0.0857999250292778,
			-0.7790957093238831, 0.05062602087855339, 0.20361340045928955,
			-0.09220357239246368, -0.042985089123249054, 0.6402009129524231,
		],
		[
			-0.18734152615070343, 0.3334723114967346, 0.31872349977493286,
			-0.6440894603729248,
		],
	],
	[
		[
			-0.5499256253242493, -0.3051784634590149, -0.08787896484136581,
			-0.1888655424118042, 0.0690685585141182, -0.8593025803565979,
			0.07704747468233109, 0.07687833160161972,
		],
		[0.04674727842211723, 0.48249712586402893],
	],
];

describe("BackpropEngine", () => {
	it("keeps weights bit-identical after 5 SGD steps", () => {
		const net = buildNet(
			[3, 4, 2],
			[ActivationType.Sigmoid, ActivationType.Linear],
			{ learningRate: 0.1, gradientClipNorm: 1 }
		);
		const rng = makePRNG(5);
		for (let step = 0; step < 5; step++) {
			backpropOnce(
				net,
				Float32Array.from({ length: 3 }, () => rng() * 2 - 1),
				Float32Array.from({ length: 2 }, () => rng() * 2 - 1)
			);
		}
		const bits = net.deps.layers.map((l) => [
			Array.from(l.weights),
			Array.from(l.bias),
		]);
		expect(bits).toEqual(FROZEN);
	});

	describe("known values on a 2 → 2 → 1 network", () => {
		// 2 passes: the previous sample's weight gradient must not carry over.
		it.each([1, 2])("should give the exact gradients on pass %i", (passes) => {
			const [hidden, output] = backpropTinyNet({}, passes);

			expectCloseArray(output.gradB, [-1.45911548]);
			expectCloseArray(output.gradW, [-0.90824004, -0.58556105]);
			expectCloseArray(hidden.gradB, [-0.17144878, 0.2103409]);
			expectCloseArray(
				hidden.gradW,
				[-0.17144878, -0.34289755, 0.2103409, 0.42068181]
			);
		});

		it("should apply one SGD step of −lr·∇L to every parameter", () => {
			const [hidden, output] = backpropTinyNet({ learningRate: 0.1 });

			expectCloseArray(output.weights, [0.5 + 0.090824, -0.6 + 0.0585561]);
			expectCloseArray(output.bias, [0.2 + 0.14591155]);
			expectCloseArray(hidden.bias, [0 + 0.01714488, 0.1 - 0.02103409]);
		});

		it("should clip each layer delta to the configured norm", () => {
			const [, output] = backpropTinyNet({ gradientClipNorm: 0.5 });

			expectCloseArray(output.gradB, [-0.5]);
		});
	});

	describe("finite-difference gradient check", () => {
		const EPS = 1e-3;
		const TOPOLOGIES = [
			{
				name: "2 → 2 sigmoid DenseSkip output",
				sizes: [2, 2],
				activations: [ActivationType.Sigmoid],
			},
			{
				name: "3 → 4 → 3 → 2 tanh/sigmoid/linear",
				sizes: [3, 4, 3, 2],
				activations: [
					ActivationType.Tanh,
					ActivationType.Sigmoid,
					ActivationType.Linear,
				],
			},
			{
				name: "3 → 4 → 4 → 2 sigmoid/relu/linear",
				sizes: [3, 4, 4, 2],
				activations: [
					ActivationType.Sigmoid,
					ActivationType.Relu,
					ActivationType.Linear,
				],
			},
		];
		const CASES = [
			ConnectionType.FullyConnected,
			ConnectionType.DenseSkip,
			ConnectionType.ResidualConnection,
		].flatMap((connection) =>
			TOPOLOGIES.map((t) => ({
				...t,
				connection,
				name: `${connection}: ${t.name}`,
			}))
		);

		function numericalGradient(
			net: Net,
			params: Float32Array,
			idx: number,
			sample: { input: Float32Array; target: Float32Array }
		): number {
			const original = params[idx];
			params[idx] = original + EPS;
			const lossPlus = lossAt(net, sample.input, sample.target);
			params[idx] = original - EPS;
			const lossMinus = lossAt(net, sample.input, sample.target);
			params[idx] = original;
			return (lossPlus - lossMinus) / (2 * EPS);
		}

		it.each(CASES)(
			"$name: analytic ∇L matches (L(w+ε) − L(w−ε)) / 2ε",
			({ sizes, activations, connection }) => {
				const net = buildNet(sizes, activations, {
					connectionType: connection,
				});
				const rng = makePRNG(3);
				const sample = {
					input: Float32Array.from({ length: sizes[0] }, () => rng() * 2 - 1),
					target: Float32Array.from(
						{ length: sizes[sizes.length - 1] },
						() => rng() * 2 - 1
					),
				};

				backpropOnce(net, sample.input, sample.target);

				for (const layer of net.deps.layers) {
					const pairs: [Float32Array, Float32Array][] = [
						[layer.weights, layer.gradW],
						[layer.bias, layer.gradB],
					];
					for (const [params, grads] of pairs) {
						for (let idx = 0; idx < params.length; idx++) {
							const numeric = numericalGradient(net, params, idx, sample);
							expect(Math.abs(grads[idx] - numeric)).toBeLessThan(
								1e-3 * Math.max(1, Math.abs(numeric))
							);
						}
					}
				}
			}
		);
	});
});

describe("mean squared error", () => {
	const output = new Float32Array([0.2, 0.5, 0.8]);
	const target = new Float32Array([1, 0, 1]);

	it("loss is the mean of the squared errors", () => {
		expect(mseLoss(output, target)).toBeCloseTo((0.64 + 0.25 + 0.04) / 3, 5);
	});

	it("gradient is 2*(output-target)/n", () => {
		const grad = mseGradient(output, target);
		expect(grad[0]).toBeCloseTo((2 * (0.2 - 1)) / 3, 5);
		expect(grad[1]).toBeCloseTo((2 * (0.5 - 0)) / 3, 5);
	});

	it.each([
		["longer", new Float32Array([1])],
		["shorter", new Float32Array([1, 0, 1, 0])],
	])(
		"loss and gradient throw when the output is %s than the target",
		(_label, badTarget) => {
			expect(() => mseLoss(output, badTarget)).toThrow(RangeError);
			expect(() => mseGradient(output, badTarget)).toThrow(RangeError);
		}
	);
});
