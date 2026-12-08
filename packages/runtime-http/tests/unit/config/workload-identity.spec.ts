import { describe, expect, it } from "@jest/globals";
import { ServiceId } from "@trading-model/primitives/primitives/general-ids";
import {
	isSpiffeId,
	normalizeServiceName,
	parseSpiffeId,
	TRUST_DOMAIN,
} from "../../../src/config/workload-identity";

const buildSpiffeId = (name: string): string =>
	`spiffe://${TRUST_DOMAIN}/ns/trading-model/sa/${name}`;

describe("workload-identity", () => {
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
			expect(parsed).toMatchObject({
				trustDomain: "trading-model.local",
				namespace: "prod",
				serviceAccount: "trader-trainer",
				serviceName: ServiceId.of("trader-trainer"),
			});
		});

		it("should tolerate unknown path shapes and keep the last segment", () => {
			const parsed = parseSpiffeId("spiffe://example.org/team/eng/svc");
			expect(parsed?.trustDomain).toBe("example.org");
			expect(parsed?.namespace).toBeUndefined();
			expect(parsed?.serviceName).toBe(ServiceId.of("svc"));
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
});
