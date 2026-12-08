import { EventEmitter } from "node:events";
import { describe, expect, it } from "@jest/globals";
import { withErrorLogging } from "../../src/redis-client-builder";

describe("withErrorLogging", () => {
	it("should handle error events and return the client", () => {
		const client = new EventEmitter();
		expect(withErrorLogging(client as never)).toBe(client);
		expect(() => client.emit("error", new Error("boom"))).not.toThrow();
	});
});
