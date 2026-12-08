import { describe, expect, it } from "@jest/globals";
import { parseServiceName } from "../../src/service-instance-name";

describe("parseServiceName", () => {
	it("should return valid core names", () => {
		expect(parseServiceName("api-gateway")).toBe("api-gateway");
		expect(parseServiceName("audit-logger")).toBe("audit-logger");
	});

	it("rejects the removed release 3.0.0 transition names", () => {
		for (const name of [
			"audit-logger-service",
			"discovery-server",
			"discovery-service",
			"financial-scraper-service",
			"message-delivery-service",
		]) {
			expect(() => parseServiceName(name)).toThrow(
				"Invalid ServiceInstanceName"
			);
		}
	});

	it("should throw for unknown names", () => {
		expect(() => parseServiceName("not-a-service")).toThrow(
			"Invalid ServiceInstanceName"
		);
	});
});
