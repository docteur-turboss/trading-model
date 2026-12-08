import type {
	Price,
	Ratio,
	Volume,
} from "@trading-model/primitives/primitives";
import { decodeInto, encode, SlidingWindowSize } from "./feature-vector-codec";

export interface CandleFeatures {
	returnRatio: Ratio;
	positionRatio: Ratio;
	rangeRatio: Ratio;
	volumeRatio: Ratio;
	close: Price;
	volume: Volume;
	open: Price;
	high: Price;
	low: Price;
}

export class FeatureVector {
	// decodeInto and buildFeatures fill every field; 0 until then.
	candle = {
		close: 0,
		volume: 0,
		returnRatio: 0,
		positionRatio: 0,
		rangeRatio: 0,
		open: 0,
		high: 0,
		low: 0,
		volumeRatio: 0,
	} as CandleFeatures;
	bias = 0;
	/** Optional signal inputs (value, age, confidence per metric), after the market block. */
	signals: Float32Array = new Float32Array(0);
	private readonly _slidingWindow = new Float32Array(SlidingWindowSize);

	constructor(data?: Float32Array) {
		if (data instanceof Float32Array) {
			decodeInto(this, data);
		}
	}

	static fromFloat32Array(data: Float32Array): FeatureVector {
		return new FeatureVector(data);
	}

	toFloat32Array(): Float32Array {
		return encode(this);
	}

	slidingWindow(): Float32Array {
		return this._slidingWindow;
	}
}
