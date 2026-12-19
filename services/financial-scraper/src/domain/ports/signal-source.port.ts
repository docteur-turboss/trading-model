import type { Dimension } from "@trading-model/contracts/wire/signals";
import type { z } from "zod";
import type { Source, SourceRequest } from "../signals";

/** What an adapter reads in a payload; the collector completes it into a `Signal`. */
export interface Observation {
	/** Tells this observation from the others of its source, subject and metric; a replay yields the same key. */
	key: string;
	/**
	 * Epoch milliseconds, never earlier than the value was public. Left out when
	 * the source gives no release time: the collection time, and the store keeps
	 * the first row, so a value is never stamped before it was public.
	 */
	observedAt?: number;
	/** The canonical payload of the request's dimension (`PAYLOADS`), checked by the collector. */
	payload: Record<string, unknown>;
}

interface AdapterContext {
	/** The request `params`, already checked against the adapter's `params` schema. */
	params: Readonly<Record<string, string>>;
	/** Collection time; absent in a backfill, which keeps the theoretical date (no better one exists). */
	ingestedAt?: number;
}

/**
 * Normalizer of one source format. Adding a source of a known format is a
 * registry entry; a new format is a new adapter. `normalize` throws when the
 * payload is not what the source documents: never a silent partial result.
 */
export interface SourceAdapter {
	readonly dimensions: readonly Dimension[];
	/** What each request of the source must give in `params`, checked when the registry loads. */
	readonly params?: z.ZodType;
	normalize(payload: unknown, context: AdapterContext): Observation[];
}

/** What a document adapter reads of one feed item; the collector completes it into a stored document (ADR-0084). */
export interface DocumentRecord {
	/** Feed item id, else URL; a replay yields the same key. */
	key: string;
	url: string;
	title: string;
	/** Title and description, for enrichment in memory; never stored. */
	text: string;
	/** ISO date, null when the feed gives none. */
	publishedAt: string | null;
	/** sha256 of the title and description; neither body nor description is kept. */
	contentHash: string;
	language: string | null;
}

/** Normalizer of a text format: documents in place of observations, same registry checks. */
export interface DocumentAdapter
	extends Pick<SourceAdapter, "dimensions" | "params"> {
	/** Throws `InvalidPayloadError` or a validation error: never a silent partial result. */
	normalizeDocuments(payload: unknown): DocumentRecord[];
}

/** A body the worker cannot decode: the source changed its format, not a transport failure. */
export class InvalidPayloadError extends Error {
	override readonly name = "InvalidPayloadError";
}

/** A non-2xx answer; `retryAfter` is the raw `Retry-After` header (seconds or HTTP date). */
export class HttpStatusError extends Error {
	override readonly name = "HttpStatusError";
	constructor(
		message: string,
		readonly status: number,
		readonly retryAfter?: string
	) {
		super(message);
	}
}

/** Resolved by a worker when the source answered 304: nothing changed since the last 200. */
export const NOT_MODIFIED = Symbol("not_modified");

/** Fetches one request of a source; rejects on a transport or HTTP error, or with `InvalidPayloadError`. */
export interface SourceWorker {
	(
		request: SourceRequest,
		auth: Source["accessPolicy"]["auth"],
		body?: Pick<Source, "format" | "delimiter">,
		signal?: AbortSignal
	): Promise<unknown>;
	/** Called with the request URL once its body is stored: only then may a 304 stand for it. */
	confirm?: (url: string) => void;
}

/** Largest response body accepted from an external source (REST worker, Binance client). */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
