import { describe, expect, it } from "@jest/globals";
import { mongoAuthFromEnv } from "../../src/mongo-utils";

describe("mongoAuthFromEnv", () => {
	it("returns the pair when both are set, nothing when neither is", () => {
		expect(
			mongoAuthFromEnv({ MONGO_USERNAME: "u", MONGO_PASSWORD: "p" })
		).toEqual({ username: "u", password: "p" });
		expect(mongoAuthFromEnv({})).toBeUndefined();
	});

	it("rejects a half-set pair", () => {
		expect(() => mongoAuthFromEnv({ MONGO_USERNAME: "u" })).toThrow(
			"must be set together"
		);
		expect(() => mongoAuthFromEnv({ MONGO_PASSWORD: "p" })).toThrow(
			"must be set together"
		);
	});
});
