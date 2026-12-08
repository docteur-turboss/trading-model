import { describe, expect, it } from "@jest/globals";
import { matchPublicRoute } from "../../src/shared/public-routes";

describe("matchPublicRoute", () => {
	it.each([
		["/events", "/v1/audit-logger/events"],
		["/events/abc-123", "/v1/audit-logger/events/:messageId"],
	])("returns the route pattern of %s, never the raw path", (path, pattern) => {
		expect(matchPublicRoute("GET", 1, "audit-logger", path)).toBe(pattern);
	});

	// ADR-0072: a service answers only the majors PUBLIC_ROUTES lists for it.
	it.each([
		["GET", 1, "financial-scraper", "/candles/symbols/BTCUSDT"],
		["GET", 2, "audit-logger", "/events"],
		// Service-to-service route, then another method on a public path.
		["POST", 1, "audit-logger", "/message"],
		["DELETE", 1, "audit-logger", "/events"],
		// Extra, missing or empty segments.
		["GET", 1, "audit-logger", "/events/a/b"],
		["GET", 1, "audit-logger", "/"],
		["GET", 1, "audit-logger", "/events/"],
		["GET", 1, "audit-logger", "/events//stats"],
		// Paths that URL normalization would rewrite.
		["GET", 1, "audit-logger", "/events/../stats"],
		["GET", 1, "audit-logger", "/events/%2e%2e/stats"],
		["GET", 1, "audit-logger", "/events/%2E./stats"],
		["GET", 1, "audit-logger", "/events/./x"],
		["GET", 1, "audit-logger", "/events\\..\\stats"],
	])("refuses %s v%i %s %s", (method, major, service, path) => {
		expect(matchPublicRoute(method, major, service, path)).toBeUndefined();
	});
});
