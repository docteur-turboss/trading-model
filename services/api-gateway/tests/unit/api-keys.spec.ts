import { describe, expect, it } from "@jest/globals";
import { parseApiKey, requiredScope } from "../../src/shared/api-keys";
import { PUBLIC_ROUTES } from "../../src/shared/public-routes";

describe("parseApiKey", () => {
	it("reads name, scopes and secret, the secret after the last colon", () => {
		expect(parseApiKey("op-01:read:s3cr3t")).toEqual({
			name: "op-01",
			scopes: ["read"],
			secret: "s3cr3t",
		});
	});

	it("accepts a svc- service name", () => {
		expect(parseApiKey("svc-edge-proxy:read:s3cr3t")).toMatchObject({
			name: "svc-edge-proxy",
		});
	});

	it("reads an optional UTC expiry before the secret, scopes may hold a colon", () => {
		expect(parseApiKey("op-01:audit:read:2026-12-31:s3cr3t")).toEqual({
			name: "op-01",
			scopes: ["audit:read"],
			secret: "s3cr3t",
			expiresAt: Date.parse("2027-01-01T00:00:00Z"),
		});
	});

	it.each([["op-01:read:2026-13-45:s3cr3t"], ["op-01:read:2026-1-1:s3cr3t"]])(
		"refuses malformed expiry %j without quoting the secret",
		(entry) => {
			const result = parseApiKey(entry) as { error: string };

			expect(result.error).toContain("expiry");
			expect(result.error).not.toContain("s3cr3t");
		}
	);

	it.each([
		["bad name!:read:s", "key name"],
		["first.last:read:s", "key name"],
		["jean dupont:read:s", "key name"],
		["owner:risk:rearm:s", "key name"],
		["ops:read:s", "key name"],
		["op-jean-dupont:read:s", "key name"],
		["op-1:read:s", "key name"],
		[`${"a".repeat(65)}:read:s`, "key name"],
		["op-01:admin:s", "scopes"],
		["op-01:s", "scopes"],
		["op-01:read:", "empty secret"],
		// Removed scope.
		["op-01:read+dlq:write:s3cr3t", "scopes"],
	])("refuses %j without quoting the secret", (entry, reason) => {
		const result = parseApiKey(entry) as { error: string };

		expect(result.error).toContain(reason);
		expect(result.error).not.toContain(":s");
	});

	it("refuses a bare secret without quoting it", () => {
		const result = parseApiKey("old-shared-secret") as { error: string };

		expect(result.error).toContain("bare secret");
		expect(result.error).not.toContain("old-shared");
	});
});

describe("requiredScope", () => {
	it("needs a scope per route family", () => {
		expect(requiredScope("GET", "/v1/trader-trainer/best-agent")).toBe("read");
		expect(requiredScope("GET", "/v1/audit-logger/events")).toBe("audit:read");
		expect(requiredScope("POST", "/v1/risk-execution/admin/kill-switch")).toBe(
			"risk:admin"
		);
		expect(
			requiredScope("POST", "/v1/risk-execution/admin/kill-switch/rearm")
		).toBe("risk:rearm");
	});

	it("only kill switch routes are public writes", () => {
		const writes = PUBLIC_ROUTES.filter((route) => !route.startsWith("GET "));

		expect(writes.every((route) => route.includes("/risk-execution/"))).toBe(
			true
		);
	});
});
