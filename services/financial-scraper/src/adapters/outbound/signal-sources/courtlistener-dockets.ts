import { createHash } from "node:crypto";
import { z } from "zod";
import type { DocumentAdapter } from "../../../domain/ports/signal-source.port";

/**
 * `GET https://www.courtlistener.com/api/rest/v4/search/?type=d` (search engine: the same
 * filter on `/dockets/`, their database, times out, issue #5015).
 * Only these fields are read: `caseName` and the slug of `docket_absolute_url` name
 * the parties (ADR-0084 decision 2).
 */
const Page = z.object({
	results: z.array(
		z.object({
			docket_id: z.number().int().positive(),
			court_id: z.string().min(1).max(32),
			dateFiled: z.iso.date().nullable(),
			suitNature: z.string().max(400).nullable(),
		})
	),
});

/** CourtListener dockets (Free Law Project): case id, court, filing date and nature of suit only. */
export const COURTLISTENER_DOCKETS: DocumentAdapter = {
	dimensions: ["legal"],
	normalizeDocuments(payload) {
		return Page.parse(payload).results.map((docket) => {
			const nature = docket.suitNature || "unspecified";
			return {
				key: String(docket.docket_id),
				url: `https://www.courtlistener.com/docket/${docket.docket_id}/`,
				title: `${docket.court_id} docket ${docket.docket_id}: ${nature}`,
				publishedAt: docket.dateFiled
					? new Date(docket.dateFiled).toISOString()
					: null,
				// Every docket is a lawsuit; the fields name no party.
				text: "lawsuit",
				contentHash: createHash("sha256")
					.update(JSON.stringify([docket.court_id, docket.dateFiled, nature]))
					.digest("hex"),
				language: "en",
			};
		});
	},
};
