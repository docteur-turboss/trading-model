import { createHash } from "node:crypto";
import { Dimension } from "@trading-model/contracts/wire/signals";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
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
					item: z.array(Item).default([]),
				})
			),
		}),
	}),
	z.object({
		feed: container(
			z.object({
				"@_xml:lang": z.string().optional(),
				entry: z.array(Item).default([]),
			})
		),
	}),
]);

/** Column widths of `signal_documents` (migration 014). */
const Url = z.url({ protocol: /^https?$/ }).max(2048);
const MAX_TITLE = 512;
const MAX_LANGUAGE = 16;

/**
 * RSS 2.0 and Atom feeds (`format: "text"`), ADR-0084 decision 3. A feed holds
 * documents, not measures, so any dimension may carry it.
 */
export const RSS: DocumentAdapter = {
	dimensions: Dimension.options,
	normalizeDocuments(payload) {
		const xml = z.string().parse(payload);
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
		return items.map((item) => {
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
			const url = Url.parse(link ?? item.guid);
			const date = item.pubDate ?? item.published ?? item.updated;
			return {
				// An empty <guid/> or <id/> parses to "".
				key: item.guid || item.id || url,
				url,
				title: item.title.slice(0, MAX_TITLE),
				// Throws on an unreadable date.
				publishedAt: date ? new Date(date).toISOString() : null,
				contentHash: createHash("sha256")
					.update(
						JSON.stringify([item.title, item.description ?? item.summary ?? ""])
					)
					.digest("hex"),
				language: language?.slice(0, MAX_LANGUAGE) || null,
			};
		});
	},
};
