import { describe, expect, it } from "@jest/globals";
import { HostPort } from "../../src/service-identity";

describe("service identity", () => {
	it("formats host and port", () => {
		const address = HostPort.toAddress({
			host: "192.168.1.1" as never,
			port: 8080 as never,
		});
		expect(address).toBe("192.168.1.1:8080");
	});
});
