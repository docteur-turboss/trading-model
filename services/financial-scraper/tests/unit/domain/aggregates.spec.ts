import { describe, expect, it } from "@jest/globals";
import type { Asset } from "@trading-model/contracts/wire/signals";
import { dailyAggregates, titleHash } from "../../../src/domain/aggregates";

const HOUR = 3_600_000;
const NOON = Date.parse("2026-03-10T12:00:00Z");
const ASSETS = new Map([
	["AAPL", { id: "AAPL", applicableDimensions: ["social", "legal"] } as Asset],
]);
const doc = (
	hoursBefore: number,
	title: string,
	eventTypes: string[] = []
) => ({
	id: `${hoursBefore}`,
	firstSeenAt: NOON - hoursBefore * HOUR,
	assetIds: ["AAPL", "UNKNOWN"],
	eventTypes,
	titleHash: titleHash(title),
});

describe("dailyAggregates", () => {
	it("counts a title once per 48 h and dates each value at its newest document", () => {
		const signals = dailyAggregates(
			[
				doc(30, "Apple sued!"),
				doc(3, "apple SUED", ["litigation"]),
				doc(2, "Other", ["litigation"]),
				doc(1, ""),
			],
			ASSETS,
			NOON
		);

		expect(
			signals.map((s) => [s.payload.metric, s.payload.value, s.observedAt])
		).toEqual([
			["legal_event_count:litigation", 2, "2026-03-10T10:00:00.000Z"],
			["news_count", 2, "2026-03-10T11:00:00.000Z"],
		]);
	});
});
