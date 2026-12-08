import { ActivationType } from "./type";

interface ActivationDefinition {
	fn(input: number): number;
	derivative(activation: number, preActivation: number): number;
}

const SQRT_2_PI = Math.sqrt(2 / Math.PI);

const geluTanh = (value: number): number =>
	Math.tanh(SQRT_2_PI * (value + 0.044715 * value ** 3));

export const ACTIVATIONS: Record<ActivationType, ActivationDefinition> = {
	[ActivationType.Sigmoid]: {
		fn: (input) => 1 / (1 + Math.exp(-input)),
		derivative: (activation) => activation * (1 - activation),
	},
	[ActivationType.Tanh]: {
		fn: (input) => Math.tanh(input),
		derivative: (activation) => 1 - activation * activation,
	},
	[ActivationType.Relu]: {
		fn: (input) => Math.max(0, input),
		derivative: (_activation, pre) => (pre > 0 ? 1 : 0),
	},
	[ActivationType.LeakyReLu]: {
		fn: (input) => (input > 0 ? input : 0.01 * input),
		derivative: (_activation, pre) => (pre > 0 ? 1 : 0.01),
	},
	[ActivationType.Elu]: {
		fn: (input) => (input >= 0 ? input : 0.01 * (Math.exp(input) - 1)),
		derivative: (_activation, pre) => (pre >= 0 ? 1 : 0.01 * Math.exp(pre)),
	},
	[ActivationType.Gelu]: {
		fn: (input) => 0.5 * input * (1 + geluTanh(input)),
		derivative: (_activation, pre) => {
			const tanhVal = geluTanh(pre);
			return (
				0.5 * (1 + tanhVal) +
				0.5 *
					pre *
					(1 - tanhVal ** 2) *
					SQRT_2_PI *
					(1 + 3 * 0.044715 * pre ** 2)
			);
		},
	},
	[ActivationType.Mish]: {
		fn: (input) => input * Math.tanh(Math.log(1 + Math.exp(input))),
		derivative: (_activation, pre) => {
			const exp = Math.exp(pre);
			const tanhVal = Math.tanh(Math.log(1 + exp));
			const sigmoid = exp / (1 + exp);
			return tanhVal + pre * (1 - tanhVal ** 2) * sigmoid;
		},
	},
	[ActivationType.Linear]: {
		fn: (input) => input,
		derivative: () => 1,
	},
};
