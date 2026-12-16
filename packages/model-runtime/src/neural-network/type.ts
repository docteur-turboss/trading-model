import {
	Percentage,
	type PositiveInt,
	type Reward,
} from "@trading-model/primitives/primitives";

export enum NormalisationType {
	MinMax = "min-max",
	ZScore = "z-score",
	DecimalScaling = "decimal-scaling",
	Border = "border",
	RobustScaling = "robust-scaling",
	LogarithmicNormalization = "logarithmic-normalization",
	None = "none",
}

export enum ActivationType {
	Sigmoid = "sigmoid",
	Tanh = "tanh",
	Relu = "relu",
	LeakyReLu = "leakyReLu",
	Gelu = "gelu",
	Elu = "elu",
	Mish = "mish",
	Linear = "linear",
}

export enum ConnectionType {
	FullyConnected = "fully-connected",
	DenseSkip = "dense-skip",
	ResidualConnection = "residual-connection",
}

export enum InitialisationType {
	Zeros = "zeros",
	LeCun = "leCun",
	He = "he",
	Xavier = "xavier",
	Random = "random",
}

export enum ExperienceKind {
	QLearning = "qlearning",
}

/** Training minimises the mean squared error with plain SGD. */
export interface NeuralNetworkConfig {
	neuronsByLayer: PositiveInt[];
	activationType?: ActivationType[];
	connectionType?: ConnectionType;
	normalisationType?: NormalisationType;
	poolMaxSize?: PositiveInt;
	perEnabled?: boolean;
	perAlpha?: number;
	perBeta?: number;
	perBetaAnneal?: boolean;
	/** Uniform [0, 1) source for weight init and replay sampling; seed it to replay a run. */
	rng?: () => number;
	learningRate?: Percentage;
	gradientClipNorm?: number;
	initialisationType?: InitialisationType;
	useBias?: boolean;
	biasInitialisationType?: InitialisationType;
}

export function mergeConfig(
	cfg: NeuralNetworkConfig
): Required<NeuralNetworkConfig> {
	return {
		useBias: cfg.useBias ?? true,
		neuronsByLayer: cfg.neuronsByLayer,
		poolMaxSize: (cfg.poolMaxSize ?? 10_000) as PositiveInt,
		learningRate: cfg.learningRate ?? Percentage.of(0.001),
		gradientClipNorm: cfg.gradientClipNorm ?? 5.0,
		normalisationType: cfg.normalisationType ?? NormalisationType.None,
		initialisationType: cfg.initialisationType ?? InitialisationType.Random,
		connectionType: cfg.connectionType ?? ConnectionType.FullyConnected,
		biasInitialisationType:
			cfg.biasInitialisationType ??
			cfg.initialisationType ??
			InitialisationType.Random,
		activationType:
			cfg.activationType ??
			new Array(cfg.neuronsByLayer.length - 1).fill(ActivationType.Relu),
		perEnabled: cfg.perEnabled ?? false,
		perAlpha: cfg.perAlpha ?? 0.6,
		perBeta: cfg.perBeta ?? 0.4,
		perBetaAnneal: cfg.perBetaAnneal ?? false,
		rng: cfg.rng ?? Math.random,
	};
}

export interface QLearningExperience {
	input: Float32Array;
	output: Float32Array;
	kind: ExperienceKind.QLearning;
	reward: Reward;
	nextState: Float32Array;
	done: boolean;
	/** Index of the output unit the policy acted on (not necessarily the argmax). */
	action: number;
	/** Bootstrap discount of this transition (γ^bars elapsed); absent: the batch's. */
	discount?: number;
	/** Symbol whose head learns from it, in a replay buffer shared by several symbols. */
	symbol?: string;
}

export type Experience = QLearningExperience;

export interface ForwardContext {
	input: Float32Array;
	output: Float32Array;
	layerZValues: Float32Array[];
	layerOutputs: Float32Array[];
}

export interface LayerMemory {
	weights: Float32Array;
	bias: Float32Array;
	fanIn: PositiveInt;
	fanOut: PositiveInt;
	gradW: Float32Array;
	gradB: Float32Array;
}
