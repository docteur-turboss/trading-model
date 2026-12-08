import { describe, expect, it } from "@jest/globals";
import { ServiceId } from "@trading-model/primitives/primitives";
import { TRUST_DOMAIN } from "../../src/config/workload-identity";
import { extractCanonicalServiceName } from "../../src/spiffe";

const buildSpiffeId = (name: string): string =>
	`spiffe://${TRUST_DOMAIN}/ns/trading-model/sa/${name}`;

describe("extractCanonicalServiceName", () => {
	it.each([
		"spiffe://other.domain/ns/autre/sa/api-gateway",
		"spiffe://trading-model.local/api-gateway",
		"spiffe://trading-model.local/ns/trading-model/sa/x/api-gateway",
		"direct-name",
		"discovery-service",
		"client:admin",
		"",
	])("should refuse %j", (id) => {
		expect(extractCanonicalServiceName(id)).toBeNull();
	});

	it("should refuse another namespace", () => {
		const id = buildSpiffeId("api-gateway");
		expect(extractCanonicalServiceName(id, "autre")).toBeNull();
	});

	it.each([
		["api-gateway", buildSpiffeId("api-gateway")],
		["trader-trainer", `URI:${buildSpiffeId("trader-trainer")}`],
		// Node reports subjectaltname as "DNS:<name>, URI:spiffe://...".
		[
			"financial-scraper",
			`DNS:financial-scraper, URI:${buildSpiffeId("financial-scraper")}`,
		],
	])("should find %s in %s", (name, id) => {
		expect(extractCanonicalServiceName(id)).toBe(ServiceId.of(name));
	});
});
