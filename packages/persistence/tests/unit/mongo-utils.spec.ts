import { afterEach, describe, expect, it } from "@jest/globals";
import {
	createPoolOptions,
	DEFAULT_MONGO_POOL_OPTIONS,
	mongoAuthFromEnv,
	resolvePoolSize,
} from "../../src/mongo-utils";

describe("pool options", () => {
	const original = process.env.MONGO_POOL_SIZE;
	afterEach(() => {
		process.env.MONGO_POOL_SIZE = original;
	});

	it("should have expected defaults", () => {
		expect(DEFAULT_MONGO_POOL_OPTIONS).toMatchObject({
			maxPoolSize: 50,
			minPoolSize: 2,
			retryWrites: true,
			socketTimeoutMS: 30_000,
		});
	});

	it("should size the pool from the value, then the env, then 50", () => {
		process.env.MONGO_POOL_SIZE = "10";
		expect(resolvePoolSize(25)).toBe(25);
		expect(resolvePoolSize()).toBe(10);
		delete process.env.MONGO_POOL_SIZE;
		expect(resolvePoolSize()).toBe(50);
	});

	it("should apply the pool sizes", () => {
		expect(createPoolOptions(20)).toMatchObject({
			maxPoolSize: 20,
			minPoolSize: 2,
		});
		expect(createPoolOptions(20, 10).minPoolSize).toBe(10);
	});
});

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
