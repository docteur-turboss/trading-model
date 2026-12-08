import { describe, expect, it } from "@jest/globals";
import type { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import AddressManager from "../../src/address-manager";

describe("AddressManager", () => {
	it("finds a service at its canonical DNS name on port 3000, no registry asked", async () => {
		const am = new AddressManager({});
		await expect(
			am.findService("financial-scraper" as ServiceInstanceName)
		).resolves.toEqual({ host: "financial-scraper", port: 3000 });
	});
});
