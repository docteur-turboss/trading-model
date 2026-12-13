import { describe, expect, it } from "@jest/globals";
import { z } from "zod";
import { featureFlag } from "../../../src/config/feature-flags";

const schema = z.object({ FEATURE_X: featureFlag(true) });

describe("featureFlag", () => {
	it("uses the default when unset", () => {
		expect(schema.parse({}).FEATURE_X).toBe(true);
		expect(z.object({ F: featureFlag(false) }).parse({}).F).toBe(false);
	});

	// The accepted spellings are those of z.stringbool (ADR-0039).
	it("parses a set value and refuses an invalid one", () => {
		expect(schema.parse({ FEATURE_X: "0" }).FEATURE_X).toBe(false);
		expect(() => schema.parse({ FEATURE_X: "maybe" })).toThrow();
	});
});
