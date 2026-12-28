import { createHash } from "node:crypto";
import { describe, expect, test } from "@jest/globals";
import { MINUTE_MS } from "@trading-model/primitives/time";
import {
	isSupportedInterval,
	type ModelManifest,
	ModelManifestSchema,
	verifyModel,
} from "../../src/model-manifest";

const weights = new Uint8Array(8);
const sha256 = createHash("sha256").update(weights).digest("hex");
const manifest = {
	symbol: "BTCUSDT",
	version: "v1",
	weights: { file: "weights.f32", dtype: "float32-le", length: 2, sha256 },
} as ModelManifest;
const model = { symbol: "BTCUSDT", version: "v1" };
const verify = (over: Partial<Parameters<typeof verifyModel>[0]> = {}) =>
	verifyModel({ model, manifest, weights, ...over });

describe("verifyModel", () => {
	test("accepts matching weights", () => {
		expect(() => verify({ model: { ...model, sha256 } })).not.toThrow();
	});

	test.each([
		[
			"another model",
			{ model: { ...model, version: "v2" } },
			"is not the expected",
		],
		["a wrong event sha256", { model: { ...model, sha256: "x" } }, "refused"],
		[
			"tampered weights",
			{ weights: new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0]) },
			"refused",
		],
		[
			"a wrong length",
			{
				manifest: { ...manifest, weights: { ...manifest.weights, length: 3 } },
			},
			"refused",
		],
	])("refuses %s", (_name, over, message) => {
		expect(() => verify(over)).toThrow(message);
	});
});

test("isSupportedInterval accepts minute and day only", () => {
	expect(isSupportedInterval(MINUTE_MS)).toBe(true);
	expect(isSupportedInterval(86_400_000)).toBe(true);
	expect(isSupportedInterval(5)).toBe(false);
});

test("the manifest genome keeps anchorBars", () => {
	const gene = {
		mode: "on_event",
		priceMove: 0.01,
		volumeMultiple: 3,
		minGap: 3,
		anchorBars: 60,
	};
	const horizon = ModelManifestSchema.shape.genome.shape.rl.shape.horizon;
	expect(horizon.parse({ frameSkip: 1, decision: gene }).decision).toEqual(
		gene
	);
});

test("an asset manifest names its encoders by version and sha256", () => {
	const part = {
		role: "encoder",
		id: "encoder.candles-1m",
		version: "v2",
		sha256,
	};
	expect(ModelManifestSchema.shape.components.parse([part])).toEqual([part]);
	expect(ModelManifestSchema.shape.role.parse("encoder")).toBe("encoder");
});

test("riskLimits.maxExposureFraction refuses 0, accepts a positive value", () => {
	const limits = ModelManifestSchema.shape.riskLimits.unwrap();
	expect(limits.safeParse({ maxExposureFraction: 0 }).success).toBe(false);
	expect(limits.safeParse({ maxExposureFraction: 0.5 }).success).toBe(true);
});
