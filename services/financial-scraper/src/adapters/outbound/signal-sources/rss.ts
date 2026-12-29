import { createHash } from "node:crypto";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { Dimension } from "@trading-model/contracts/wire/signals";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import { CANDLES_REJECTED_TOTAL } from "../../../config/metrics";
import {
	type DocumentAdapter,
	InvalidPayloadError,
} from "../../../domain/ports/signal-source.port";

const PARSER = new XMLParser({
	ignoreAttributes: false,
	parseTagValue: false,
	htmlEntities: true,
	isArray: (name) => ["item", "entry", "link"].includes(name),
});

/** An element with attributes parses to an object holding its text in `#text`. */
const Text = z
	.union([z.string(), z.object({ "#text": z.string() })])
	.transform((node) => (typeof node === "string" ? node : node["#text"]));

const Link = z.union([
	z.string(),
	z.object({ "@_href": z.string(), "@_rel": z.string().optional() }),
]);

const Item = z.object({
	guid: Text.optional(),
	id: Text.optional(),
	link: z.array(Link).default([]),
	title: Text.pipe(z.string().min(1)),
	pubDate: Text.optional(),
	published: Text.optional(),
	updated: Text.optional(),
	description: Text.optional(),
	summary: Text.optional(),
});

/** An empty `<channel/>` or `<feed/>` parses to an empty string. */
const container = <TSchema extends z.ZodType>(schema: TSchema) =>
	z.preprocess((node) => (node === "" ? {} : node), schema);

const Feed = z.union([
	z.object({
		rss: z.object({
			channel: container(
				z.object({
					language: Text.optional(),
					item: z.array(z.unknown()).default([]),
				})
			),
		}),
	}),
	z.object({
		feed: container(
			z.object({
				"@_xml:lang": z.string().optional(),
				entry: z.array(z.unknown()).default([]),
			})
		),
	}),
]);

/** Column widths of `signal_documents` (migration 014). */
const Url = z.url({ protocol: /^https?$/ }).max(2048);
const MAX_TITLE = 512;
const MAX_LANGUAGE = 16;

/** A date without zone (letter or ±hh:mm ending) is read in UTC, not in the pod's zone; a date-only ISO is already UTC. */
const withZone = (date: string) =>
	/[a-z]$|[+-]\d{2}:?\d{2}$|^\d{4}-\d{2}-\d{2}$/i.test(date)
		? date
		: `${date}${date.includes("T") ? "Z" : " UTC"}`;

/**
 * RSS 2.0 and Atom feeds (`format: "text"`), ADR-0084 decision 3. A feed holds
 * documents, not measures, so any dimension may carry it.
 */
export const RSS: DocumentAdapter = {
	dimensions: Dimension.options,
	normalizeDocuments(payload) {
		// Some feeds put bare `&` in titles and links (issue #4648): escape any `&` that starts no entity.
		const xml = z
			.string()
			.parse(payload)
			.replace(/&(?!(?:[a-z][\w.-]*|#\d+|#x[\da-f]+);)/gi, "&amp;");
		// The parser alone accepts truncated XML.
		const valid = XMLValidator.validate(xml);
		if (valid !== true) {
			throw new InvalidPayloadError(`Invalid XML: ${valid.err.msg}`);
		}
		const feed = Feed.parse(PARSER.parse(xml));
		const [items, language] =
			"rss" in feed
				? [feed.rss.channel.item, feed.rss.channel.language]
				: [feed.feed.entry, feed.feed["@_xml:lang"]];
		return items.flatMap((raw) => {
			const parsed = Item.safeParse(raw);
			const reject = (reason: string) => {
				CANDLES_REJECTED_TOTAL.inc({ reason });
				getLogger().warn("Feed item dropped", { reason });
				return [];
			};
			if (!parsed.success) {
				return reject("rss_item");
			}
			const item = parsed.data;
			// Atom: the `alternate` link (the default rel); RSS: the text of `<link>`.
			const link = item.link
				.map((node) =>
					typeof node === "string"
						? node
						: (node["@_rel"] ?? "alternate") === "alternate"
							? node["@_href"]
							: undefined
				)
				.find(Boolean);
			// An RSS item without <link> may give its permalink as guid.
			const url = Url.safeParse(link ?? item.guid);
			if (!url.success) {
				return reject("rss_link");
			}
			const date = item.pubDate ?? item.published ?? item.updated;
			const time = date ? Date.parse(withZone(date)) : null;
			if (time !== null && Number.isNaN(time)) {
				return reject("rss_date");
			}
			const text = [item.title, item.description ?? item.summary ?? ""];
			return {
				text: text.join("\n"),
				// An empty <guid/> or <id/> parses to "".
				key: item.guid || item.id || url.data,
				url: url.data,
				title: item.title.slice(0, MAX_TITLE),
				publishedAt: time === null ? null : new Date(time).toISOString(),
				contentHash: createHash("sha256")
					.update(JSON.stringify(text))
					.digest("hex"),
				language: language?.slice(0, MAX_LANGUAGE) || null,
			};
		});
	},
};
