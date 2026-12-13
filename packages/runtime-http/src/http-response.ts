import type { IncomingMessage } from "node:http";
import {
	HTTP_STATUS,
	type HttpStatusCode,
} from "@trading-model/contracts/http-status";
import type { URLString } from "@trading-model/primitives/primitives";
import type { z } from "zod";
import { createHttpClientError } from "./http-client-errors";
import type { HttpMethod } from "./http-types";

interface ResponseCollectionContext<TResponse> {
	res: IncomingMessage;
	method: HttpMethod;
	urlStr: URLString;
	schema?: z.ZodType<TResponse>;
}

/** Largest body accepted: 16 MiB, far above any known answer (Binance, signal sources: well under 1 MiB). */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export function collectResponseBody<TResponse>(
	context: ResponseCollectionContext<TResponse>
): Promise<TResponse | undefined> {
	const { res, method, urlStr, schema } = context;
	return new Promise<TResponse | undefined>((resolve, reject) => {
		let data = "";
		let bytes = 0;
		res.on("error", reject);
		res.setEncoding("utf8");

		res.on("data", (chunk: string) => {
			bytes += Buffer.byteLength(chunk);
			if (bytes > MAX_RESPONSE_BYTES) {
				res.destroy();
				return reject(
					new Error(
						`Response body over ${MAX_RESPONSE_BYTES} bytes on ${method} ${urlStr}`
					)
				);
			}
			data += chunk;
		});
		res.on("end", () => {
			if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
				return reject(
					createHttpClientError(
						`HTTP ${res.statusCode} on ${method} ${urlStr}`,
						res.statusCode as HttpStatusCode
					)
				);
			}

			if (res.statusCode === HTTP_STATUS.NO_CONTENT) {
				return resolve(undefined);
			}

			try {
				const parsed: unknown = (res.headers["content-type"] || "").startsWith(
					"application/json"
				)
					? JSON.parse(data)
					: data;
				resolve(schema ? schema.parse(parsed) : (parsed as TResponse));
			} catch (err) {
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	});
}
