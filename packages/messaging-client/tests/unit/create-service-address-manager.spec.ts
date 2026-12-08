import { describe, expect, it } from "@jest/globals";
import { createServiceAddressManager } from "../../src/create-service-address-manager";

describe("createServiceAddressManager", () => {
	it.each([
		["its canonical DNS name", "financial-scraper", "financial-scraper"],
		["DNS_NAME_MAP when mapped", "api-gateway", "127.0.0.1"],
	])("finds a service at %s, on port 3000", async (_name, service, host) => {
		const { FIND_A_SERVICE } = createServiceAddressManager({
			DNS_NAME_MAP: { "api-gateway": "127.0.0.1" },
		});
		await expect(FIND_A_SERVICE(service as never)).resolves.toEqual({
			host,
			port: 3000,
		});
	});
});
