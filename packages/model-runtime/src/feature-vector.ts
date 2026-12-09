import type {
	Price,
	Ratio,
	Volume,
} from "@trading-model/primitives/primitives";
import {
	decodeInto,
	encode,
	FEATURE_FIELDS,
	SlidingWindowSize,
} from "./feature-vector-codec";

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
	candle = Object.fromEntries(
		FEATURE_FIELDS.map(([, key]) => [key, 0])
	) as unknown as CandleFeatures;
	bias = 0;
	/** Optional signal inputs (value, age, confidence per metric), after the market block. */
	signals: Float32Array = new Float32Array(0);
	private readonly _slidingWindow = new Float32Array(SlidingWindowSize);

	constructor(data?: Float32Array) {
		if (data instanceof Float32Array) {
			decodeInto(this, data);
		}
	}

	toFloat32Array(): Float32Array {
		return encode(this);
	}

	slidingWindow(): Float32Array {
		return this._slidingWindow;
	}
}
