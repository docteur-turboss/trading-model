import { describe, expect, it, jest } from "@jest/globals";
import { TRADER_TRAINER_ENV_SCHEMA } from "../../../../src/infrastructure/config/env";

// Importing env.ts parses process.env into ENV; only the schema is under test here.
jest.mock("@trading-model/runtime-http/config/validate-env", () => ({
	validateEnv: () => ({}),
}));

function makeValidEnv(): Record<string, string> {
	return {
		NODE_ENV: "test",
		PORT: "3001",
		TLS_KEY_PATH: "/certs/key.pem",
		TLS_CERT_PATH: "/certs/cert.pem",
		TLS_CA_PATH: "/certs/ca.pem",
		INSTANCE_ID: "test-1",
		SERVICE_NAME: "trader-trainer",
		TRAINER_SYMBOLS: "BTCUSDT",
		TRAINER_VALIDATION_SPLIT: "0.2",
		TRAINER_GENERATIONS: "10",
		TRAINER_POPULATION_SIZE: "5",
		TRAINER_TIME_BUDGET_MS: "60000",
		TRAINER_EPISODES_PER_INDIVIDUAL: "2",
	};
}

const parse = (overrides: Record<string, string | undefined> = {}) =>
	TRADER_TRAINER_ENV_SCHEMA.safeParse({ ...makeValidEnv(), ...overrides });

describe("Env Schema", () => {
	it("rejects a signal key that is not SUBJECT:dimension:metric", () => {
		const accepts = (keys: string) =>
			parse({ TRAINER_SIGNAL_FEATURES: keys }).success;

		expect(accepts("BTC:social:pageviews, EA:macro:cpi")).toBe(true);
		expect(accepts("BTC:social")).toBe(false);
		expect(accepts("BTC:social:pageviews:x")).toBe(false);
	});

	it("should parse a valid environment and coerce strings to integers", () => {
		const result = parse({
			TRAINER_POPULATION_SIZE: "10",
			TRAINER_INTERVAL_MS: "60000",
		});

		expect(result.success).toBe(true);
		expect(result.data).toMatchObject({
			TRAINER_POPULATION_SIZE: 10,
			TRAINER_INTERVAL_MS: 60000,
		});
	});

	it("should apply default values for optional trainer fields", () => {
		const result = TRADER_TRAINER_ENV_SCHEMA.safeParse({
			TLS_KEY_PATH: "/key.pem",
			TLS_CERT_PATH: "/cert.pem",
			TLS_CA_PATH: "/ca.pem",
			INSTANCE_ID: "test-1",
			SERVICE_NAME: "trader-trainer",
		});

		expect(result.success).toBe(true);
		expect(result.data).toMatchObject({
			NODE_ENV: "development",
			PORT: 3000,
			TRAINER_VALIDATION_SPLIT: 0.15,
			TRAINER_GENERATIONS: 50,
			TRAINER_POPULATION_SIZE: 20,
			TRAINER_INTERVAL_MS: 14_400_000,
			TRAINER_SYMBOLS: "BTCUSDT,ETHUSDT",
		});
	});

	it.each([
		["TLS_KEY_PATH", undefined],
		["INSTANCE_ID", undefined],
		["TRAINER_VALIDATION_SPLIT", "1.5"],
		["TRAINER_VALIDATION_SPLIT", "-0.1"],
		["TRAINER_VALIDATION_SPLIT", "0"],
		["TRAINER_VALIDATION_SPLIT", "1"],
		["TRAINER_TEST_SPLIT", "0"],
		["TRAINER_TEST_SPLIT", "1"],
		["TRAINER_GENERATIONS", "0"],
		["PORT", "-1"],
	])("should reject %s = %s", (name, value) => {
		expect(parse({ [name]: value }).success).toBe(false);
	});

	it.each(["TRAINER_TEST_SPLIT", "TRAINER_VALIDATION_SPLIT"])(
		"should accept %s of 0.15",
		(name) => {
			expect(parse({ [name]: "0.15" }).success).toBe(true);
		}
	);
});
