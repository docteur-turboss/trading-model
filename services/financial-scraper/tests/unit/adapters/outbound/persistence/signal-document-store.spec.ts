import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const MOCK_QUERY = jest.fn<(...args: any[]) => any>();

import { createMySqlSignalDocumentStore } from "../../../../../src/adapters/outbound/persistence/signal-document-store";

const MySqlSignalDocumentStore = createMySqlSignalDocumentStore({
	promise: () => ({ query: MOCK_QUERY }),
} as never);

const DOC = {
	id: "a".repeat(64),
	sourceId: "press-feed",
	url: "https://example.org/a",
	title: "Title",
	publishedAt: "2026-11-04T12:40:00.000Z",
	contentHash: "b".repeat(64),
	language: "en",
	enrichment: { assetIds: ["AAPL"], eventTypes: [] },
};

beforeEach(() => {
	jest.clearAllMocks();
	MOCK_QUERY.mockResolvedValue([{}]);
});

describe("MySqlSignalDocumentStore", () => {
	it("inserts rows, keeping a stored document as it was", async () => {
		await MySqlSignalDocumentStore.save([DOC, { ...DOC, publishedAt: null }]);

		const [sql, [rows]] = MOCK_QUERY.mock.calls[0] as [string, any[][]];
		expect(sql).toContain("ON DUPLICATE KEY UPDATE id = id");
		expect(rows[0][4]).toEqual(new Date(DOC.publishedAt));
		expect(rows[1][4]).toBeNull();
		expect(rows[0].slice(7)).toEqual([
			"keyword-rules",
			"1",
			'{"assetIds":["AAPL"],"eventTypes":[]}',
		]);
	});

	it("reads the documents first seen since a date", async () => {
		MOCK_QUERY.mockResolvedValue([
			[
				{
					id: DOC.id,
					first_seen_at: new Date(DOC.publishedAt),
					enrichment_result: DOC.enrichment,
				},
			],
		]);

		await expect(MySqlSignalDocumentStore.findSince(0)).resolves.toEqual([
			{
				...DOC.enrichment,
				id: DOC.id,
				firstSeenAt: Date.parse(DOC.publishedAt),
			},
		]);
	});
});
