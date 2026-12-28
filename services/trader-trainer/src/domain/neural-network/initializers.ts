import { InitialisationType } from "@trading-model/model-runtime/neural-network/type";
import { sampleGaussian } from "@trading-model/model-runtime/noise";

export interface LayerDims {
	fanIn: number;
	fanOut: number;
}

type WeightInitializer = (dims: LayerDims, rng?: () => number) => number;

export const INITIALIZERS: Record<InitialisationType, WeightInitializer> = {
	[InitialisationType.Zeros]: () => 0,
	[InitialisationType.He]: (dims, rng = Math.random) =>
		sampleGaussian(rng, Math.sqrt(2 / dims.fanIn)),
	[InitialisationType.Xavier]: (dims, rng = Math.random) =>
		(rng() * 2 - 1) * Math.sqrt(6 / (dims.fanIn + dims.fanOut)),
	[InitialisationType.LeCun]: (dims, rng = Math.random) =>
		sampleGaussian(rng, Math.sqrt(1 / dims.fanIn)),
	[InitialisationType.Random]: (_dims, rng = Math.random) => rng() * 2 - 1,
};
