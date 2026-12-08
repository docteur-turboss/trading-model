import { describe, expect, it } from "@jest/globals";
import { ServiceId } from "@trading-model/primitives/primitives";
import { TRUST_DOMAIN } from "../../src/config/workload-identity";
import {
	extractCanonicalServiceName,
	isSpiffeId,
	normalizeServiceName,
	parseSpiffeId,
} from "../../src/spiffe";

const buildSpiffeId = (name: string): string =>
	`spiffe://${TRUST_DOMAIN}/ns/trading-model/sa/${name}`;

describe("isSpiffeId", () => {
	it("should accept valid SPIFFE IDs", () => {
		expect(isSpiffeId(buildSpiffeId("audit-logger"))).toBe(true);
	});

	it.each(["client:gateway", "direct-name", "spiffe://", ""])(
		"should reject %j",
		(id) => expect(isSpiffeId(id)).toBe(false)
	);
});

describe("parseSpiffeId", () => {
	it("should parse the platform scheme into components", () => {
		const parsed = parseSpiffeId(
			"spiffe://trading-model.local/ns/prod/sa/trader-trainer"
		);
		expect(parsed).toEqual({
			trustDomain: "trading-model.local",
			namespace: "prod",
			serviceName: ServiceId.of("trader-trainer"),
		});
	});

	it("should tolerate unknown path shapes and keep the last segment", () => {
		expect(parseSpiffeId("spiffe://example.org/team/eng/svc")).toEqual({
			trustDomain: "example.org",
			serviceName: ServiceId.of("svc"),
		});
	});

	it.each(["https://example.org/svc", "spiffe://", ""])(
		"should return null for %j",
		(id) => expect(parseSpiffeId(id)).toBeNull()
	);
});

it.each(["api-gateway", "some-future-service"])(
	"normalizeServiceName passes through %s",
	(name) => expect(normalizeServiceName(name)).toBe(ServiceId.of(name))
);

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
