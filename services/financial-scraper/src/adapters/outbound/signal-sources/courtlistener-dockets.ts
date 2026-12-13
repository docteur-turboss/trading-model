import { createHash } from "node:crypto";
import { z } from "zod";
import type { DocumentAdapter } from "../../../domain/ports/signal-source.port";

/**
 * `GET https://www.courtlistener.com/api/rest/v4/dockets/?fields=id,court_id,date_filed,nature_of_suit`.
 * Only these fields are read: `case_name` and the slug of `absolute_url` name
 * the parties (ADR-0084 decision 2).
 */
const Page = z.object({
	results: z.array(
		z.object({
			id: z.number().int().positive(),
			court_id: z.string().min(1).max(32),
			date_filed: z.iso.date().nullable(),
			nature_of_suit: z.string().max(400),
		})
	),
});

/** CourtListener dockets (Free Law Project): case id, court, filing date and nature of suit only. */
export const COURTLISTENER_DOCKETS: DocumentAdapter = {
	dimensions: ["legal"],
	normalizeDocuments(payload) {
		return Page.parse(payload).results.map((docket) => {
			const nature = docket.nature_of_suit || "unspecified";
			return {
				key: String(docket.id),
				url: `https://www.courtlistener.com/docket/${docket.id}/`,
				title: `${docket.court_id} docket ${docket.id}: ${nature}`,
				publishedAt: docket.date_filed
					? new Date(docket.date_filed).toISOString()
					: null,
				// Every docket is a lawsuit; the fields name no party.
				text: "lawsuit",
				contentHash: createHash("sha256")
					.update(JSON.stringify([docket.court_id, docket.date_filed, nature]))
					.digest("hex"),
				language: "en",
			};
		});
	},
};
