import { describe, expect, it, jest } from "@jest/globals";
import { logger } from "@trading-model/runtime-http/logger";
import { z } from "zod";
import { BaseEnvSchema } from "../../../src/config/env";
import { validateEnv } from "../../../src/config/validate-env";

const TLS = {
	TLS_KEY_PATH: "/key.pem",
	TLS_CERT_PATH: "/cert.pem",
	TLS_CA_PATH: "/ca.pem",
};
const parse = (env: Record<string, string | undefined>) =>
	BaseEnvSchema.parse({ ...TLS, ...env });

describe("BaseEnvSchema", () => {
	it.each([
		[
			"defaults",
			{},
			{ PORT: 3000, LOG_LEVEL: "info", NODE_ENV: "development" },
		],
		[
			"all fields",
			{ NODE_ENV: "production", PORT: "443", LOG_LEVEL: "error" },
			{ NODE_ENV: "production", PORT: 443, LOG_LEVEL: "error" },
		],
		// like the global logger
		["LOG_LEVEL in any case", { LOG_LEVEL: "DEBUG" }, { LOG_LEVEL: "debug" }],
	])("parses %s", (_name, env, expected) => {
		expect(parse(env)).toMatchObject(expected);
	});

	it.each([{ NODE_ENV: "invalid" }, { PORT: "0" }, { TLS_KEY_PATH: "" }])(
		"rejects %o",
		(env) => {
			expect(() => parse(env)).toThrow();
		}
	);
});

describe("validateEnv", () => {
	it("returns parsed data on success", () => {
		Object.assign(process.env, TLS);
		expect(validateEnv(BaseEnvSchema).TLS_KEY_PATH).toBe("/key.pem");
	});

	it("logs the field errors and throws a configuration error on failure", () => {
		const error = jest.spyOn(logger, "error").mockImplementation(() => {
			// silenced: the call itself is asserted
		});
		const schema = z.object({ REQUIRED_FOR_TEST: z.string() });

		expect(() => validateEnv(schema)).toThrow("Environment validation failed");
		expect(error).toHaveBeenCalledWith("Invalid environment configuration", {
			issues: [expect.objectContaining({ path: "REQUIRED_FOR_TEST" })],
		});
		error.mockRestore();
	});
});
