import type { Asset } from "@trading-model/contracts/wire/signals";

/** Keyword rules of ADR-0084 (option A). Change the version with any rule. */
export const ENRICHER = { tool: "keyword-rules", version: "1" } as const;

const LITIGATION =
	/\b(lawsuits?|litigation|su(e|es|ed|ing)|indict(|s|ed|ment|ments)|class[ -]action|complaints?)\b/i;

/** Whole word, case-sensitive: "apple" the fruit is not "Apple". */
const names = (text: string, name: string) =>
	new RegExp(
		`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
		"u"
	).test(text);

/** Subjects named by `entityNames` and event types found in the text of a document. */
export function enrich(text: string, assets: Iterable<Asset>) {
	return {
		assetIds: [...assets]
			.filter((asset) => asset.entityNames?.some((name) => names(text, name)))
			.map((asset) => asset.id),
		eventTypes: LITIGATION.test(text) ? ["litigation"] : [],
	};
}
