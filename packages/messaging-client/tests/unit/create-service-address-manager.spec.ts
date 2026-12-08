import { describe, expect, it } from "@jest/globals";
import { createServiceAddressManager } from "../../src/create-service-address-manager";

describe("createServiceAddressManager", () => {
	it("exposes the manager and a lookup bound to it and to DNS_NAME_MAP", async () => {
		const out = createServiceAddressManager({
			DNS_NAME_MAP: { "api-gateway": "127.0.0.1" },
		});
		const found = { host: "127.0.0.1", port: 3000 };
		await expect(
			out.AddressManager.findService("api-gateway" as never)
		).resolves.toEqual(found);
		await expect(out.FIND_A_SERVICE("api-gateway" as never)).resolves.toEqual(
			found
		);
	});
});
