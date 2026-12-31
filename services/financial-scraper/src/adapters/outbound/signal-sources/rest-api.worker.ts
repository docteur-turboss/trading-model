import { normalizeError } from "@trading-model/contracts/errors";
import {
	HttpStatusError,
	InvalidPayloadError,
	MAX_BODY_BYTES,
	NOT_MODIFIED,
	type SourceWorker,
} from "../../../domain/ports/signal-source.port";

const TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const UNAVAILABLE_RETRY_MS = 5000;
const UNAVAILABLE = new Set([502, 503, 504]);
const ACCEPT = {
	json: "application/json",
	csv: "text/csv",
	text: "text/plain",
};

/** RFC 4180 table to records keyed by the header line; a row of the wrong width is refused. */
function parseCsv(csv: string, delimiter: string): Record<string, string>[] {
	// The added line break ends the last row like any other.
	const text = `${csv}\n`;
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch !== '"') {
				field += ch;
			} else if (text[i + 1] === '"') {
				field += '"';
				i++;
			} else {
				quoted = false;
			}
		} else if (ch === '"' && field === "") {
			quoted = true;
		} else if (ch === delimiter) {
			row.push(field);
			field = "";
		} else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") {
				i++;
			}
			if (row.length > 0 || field !== "") {
				row.push(field);
				rows.push(row);
			}
			row = [];
			field = "";
		} else {
			field += ch;
		}
	}
	if (quoted) {
		throw new Error("unterminated quote");
	}
	const [header = [], ...lines] = rows;
	return lines.map((line, index) => {
		if (line.length !== header.length) {
			throw new Error(
				`row ${index + 2} has ${line.length} columns, not ${header.length}`
			);
		}
		return Object.fromEntries(
			header.map((name, column) => [name, line[column]])
		);
	});
}

async function readBounded(response: Response, host: string): Promise<string> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body ?? []) {
		size += chunk.length;
		if (size > MAX_BODY_BYTES) {
			throw new Error(`Body from ${host} over ${MAX_BODY_BYTES} bytes`);
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8").replace(/^﻿/, "");
}

/** Insert as newest; past the bound the oldest entry goes (Map keeps insertion order). */
function remember(
	map: Map<string, Record<string, string>>,
	url: string,
	value: Record<string, string>,
	max: number
) {
	map.delete(url);
	map.set(url, value);
	if (map.size > max) {
		map.delete(map.keys().next().value as string);
	}
}

/**
 * A 202 or an empty 2xx (a bot wall, a queue) is a failed fetch, not a new
 * format; a 200 feed without markup stays an invalid payload. `seen` (status,
 * type, size) goes in both errors.
 */
function checkContent(
	status: number,
	text: string,
	format: string,
	seen: string
): void {
	if (status !== 200 || !text.trim()) {
		throw new HttpStatusError(`No content: ${seen}`, status);
	}
	if (format === "text" && !text.trimStart().startsWith("<")) {
		throw new InvalidPayloadError(`Body is not XML (${seen})`);
	}
}

/**
 * GET of the request URL, JSON body (or CSV / text, as
 * the source declares), 5 MB at most, JSON included. Rejects on a network
 * error, after 3 attempts of 30 s each (only a timeout is retried, at once: the
 * ECB API is slow when it publishes, and a 502, 503 or 504 after 5 s), or on a non-2xx status; no other retry
 * here, the collector spaces the next ticks of a failing source. A body that cannot be decoded
 * rejects with an `InvalidPayloadError`. A 2xx other than 200, or an empty
 * body, rejects with an `HttpStatusError` (status, type and size, never the body).
 *
 * Validators (`ETag`, `Last-Modified`) of a response are kept in memory per
 * expanded URL, without the body, once the collector calls `confirm(url)` after
 * storing it (a 304 must never hide a body that was not stored); they are sent
 * back and a 304 resolves `NOT_MODIFIED`.
 * Each map keeps `maxValidators` URLs at most, oldest dropped first: below the
 * number of URLs in use, an entry is evicted before its reuse. Lost on restart.
 */
export function createRestApiWorker(
	userAgent: string,
	maxValidators: number
): SourceWorker {
	const validators = new Map<string, Record<string, string>>();
	const pending = new Map<string, Record<string, string>>();
	const worker: SourceWorker = async (request, auth, body, signal) => {
		const url = new URL(request.url);
		const format = body?.format ?? "json";
		const headers: Record<string, string> = {
			accept: ACCEPT[format],
			"user-agent": userAgent,
		};
		if (auth !== "none") {
			// An unset key never gets here: the source is not scheduled.
			const key = process.env[auth.env] ?? "";
			if (auth.in === "header") {
				headers[auth.name] = key;
			} else {
				url.searchParams.set(auth.name, key);
			}
		}
		Object.assign(headers, validators.get(request.url));
		// Rethrown with the host only: a query key must not reach a log.
		let response: Response | undefined;
		// Each attempt lasts TIMEOUT_MS, longer than any source's request spacing (>= 7.5 s).
		for (let attempt = 1; !response; attempt++) {
			response = await fetch(url, {
				headers,
				// A redirect would forward a header key to another host.
				redirect: "error",
				signal: AbortSignal.any([
					...(signal ? [signal] : []),
					AbortSignal.timeout(TIMEOUT_MS),
				]),
			}).catch((err: unknown): undefined => {
				const { name } = normalizeError(err);
				if (name === "TimeoutError" && attempt < MAX_ATTEMPTS) {
					return;
				}
				throw new Error(`${name} from ${url.host}`);
			});
			// A daily source that answers 503 once must not raise SignalCollectionFailing for 24 h.
			if (
				response &&
				UNAVAILABLE.has(response.status) &&
				attempt < MAX_ATTEMPTS
			) {
				await response.body?.cancel();
				response = undefined;
				await new Promise((resolve) =>
					setTimeout(resolve, UNAVAILABLE_RETRY_MS)
				);
			}
		}
		if (response.status === 304) {
			await response.body?.cancel();
			return NOT_MODIFIED;
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new HttpStatusError(
				`HTTP ${response.status} from ${url.host}`,
				response.status,
				response.headers.get("retry-after") ?? undefined
			);
		}
		const etag = response.headers.get("etag");
		const modified = response.headers.get("last-modified");
		validators.delete(request.url);
		remember(
			pending,
			request.url,
			{
				...(etag && { "if-none-match": etag }),
				...(modified && { "if-modified-since": modified }),
			},
			maxValidators
		);
		// Read, then parse: a body cut by the network stays a transport error.
		const text = await readBounded(response, url.host);
		const seen = `HTTP ${response.status} from ${url.host}, ${response.headers.get("content-type") ?? "no content-type"}, ${Buffer.byteLength(text)} bytes`;
		checkContent(response.status, text, format, seen);
		try {
			return format === "json"
				? JSON.parse(text)
				: format === "csv"
					? parseCsv(text, body?.delimiter ?? ",")
					: text;
		} catch (err) {
			throw new InvalidPayloadError(
				`Body is not ${format}: ${normalizeError(err).message} (${seen})`
			);
		}
	};
	worker.confirm = (url) => {
		const entry = pending.get(url);
		if (entry) {
			remember(validators, url, entry, maxValidators);
			pending.delete(url);
		}
	};
	return worker;
}
