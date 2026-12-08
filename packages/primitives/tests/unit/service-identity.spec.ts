import { describe, expect, it } from "@jest/globals";
import { HostPort, ServiceIdentity } from "../../src/service-identity";

describe("service identity", () => {
	it("keys an instance without its region", () => {
		const key = ServiceIdentity.toKey({
			serviceName: "audit-logger" as never,
			instanceId: "node-42" as never,
			region: "us-east-1" as never,
		});
		expect(key).toBe("audit-logger:node-42");
	});

	it("formats host and port", () => {
		const address = HostPort.toAddress({
			host: "192.168.1.1" as never,
			port: 8080 as never,
		});
		expect(address).toBe("192.168.1.1:8080");
	});
});
