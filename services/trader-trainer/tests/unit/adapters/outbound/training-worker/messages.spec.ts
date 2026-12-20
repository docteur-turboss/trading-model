import { describe, expect, it } from "@jest/globals";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import type { Price } from "@trading-model/primitives/primitives";
import {
	decodeWindowSets,
	encodeWindowSets,
} from "../../../../../src/adapters/outbound/training-worker/messages";
import { encoded } from "../../../../../src/domain/genetic-algorithm/rl-backend";

describe("window set wire format", () => {
	it("encodes decoded features as a view of the transferred buffer", () => {
		const step = { price: 1 as Price, features: new FeatureVector() };
		const set = { id: "w", train: [step], validation: [step] };
		const [wire] = encodeWindowSets([set]);
		const [decoded] = decodeWindowSets([wire]);

		expect(encoded(decoded.train[0].features).buffer).toBe(
			wire.train.features.buffer
		);
	});
});
