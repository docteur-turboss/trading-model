import { describe, expect, it } from "@jest/globals";
import { parseServiceName } from "../../src/service-instance-name";

describe("parseServiceName", () => {
	it("should return valid core names", () => {
		expect(parseServiceName("api-gateway")).toBe("api-gateway");
	});

	// All but the last are release 3.0.0 transition names, removed since.
	it.each([
		"audit-logger-service",
		"discovery-server",
		"discovery-service",
		"financial-scraper-service",
		"message-delivery-service",
		"not-a-service",
	])("rejects %s", (name) => {
		expect(() => parseServiceName(name)).toThrow("Invalid ServiceInstanceName");
	});
});
