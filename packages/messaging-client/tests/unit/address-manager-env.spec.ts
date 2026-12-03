import { describe, expect, it } from "@jest/globals";
import { AddressManagerEnvSchema } from "../../src/config/address-manager-env";

describe("AddressManagerEnvSchema", () => {
	const baseEnv = {
		TLS_KEY_PATH: "/key.pem",
		TLS_CERT_PATH: "/cert.pem",
		TLS_CA_PATH: "/ca.pem",
		SERVICE_NAME: "test-service",
		INSTANCE_ID: "instance-1",
	};

	it("uses defaults for optional fields", () => {
		const result = AddressManagerEnvSchema.parse(baseEnv);
		expect(result.APP_VERSION).toBe("1.0.0");
		expect(result.DNS_NAME_MAP).toEqual({});
	});

	it("parses DNS_NAME_MAP JSON correctly", () => {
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
