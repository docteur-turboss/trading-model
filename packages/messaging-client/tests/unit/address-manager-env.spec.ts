import { describe, expect, it } from "@jest/globals";
import { AddressManagerEnvSchema } from "../../src/config/address-manager-env";

describe("AddressManagerEnvSchema", () => {
	const baseEnv = {
		SERVICE_NAME: "test-service",
		INSTANCE_ID: "instance-1",
	};

	it("parses DNS_NAME_MAP JSON, defaults APP_VERSION and DNS_NAME_MAP", () => {
		const defaults = AddressManagerEnvSchema.parse(baseEnv);
		expect(defaults.APP_VERSION).toBe("1.0.0");
		expect(defaults.DNS_NAME_MAP).toEqual({});
		const result = AddressManagerEnvSchema.parse({
			...baseEnv,
			DNS_NAME_MAP: '{"discovery-service":"ds.example.com"}',
		});
		expect(result.DNS_NAME_MAP).toEqual({
			"discovery-service": "ds.example.com",
		});
	});

	it.each(["not-json", '"string-value"', "[]"])(
		"rejects DNS_NAME_MAP %s",
		(value) => {
			expect(() =>
				AddressManagerEnvSchema.parse({ ...baseEnv, DNS_NAME_MAP: value })
			).toThrow("DNS_NAME_MAP");
		}
	);

	it("rejects missing required fields", () => {
		expect(() => AddressManagerEnvSchema.parse({})).toThrow();
	});
});
