import https from "node:https";
import {
	type DurationMs,
	URLString,
} from "@trading-model/primitives/primitives";
import type { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { sleep } from "@trading-model/primitives/sleep";
import type { z } from "zod";
import type { TlsPaths, TlsPemBundle } from "./config/tls-paths";
import {
	computeRetryDelay,
	createHttpClientTimeoutError,
	DEFAULT_RETRY_COUNT,
	isConnectionRefused,
	shouldRetry,
} from "./http-client-errors";
import { collectResponseBody } from "./http-response";
import { loadTlsPemBundleSync } from "./http-tls-loader";
import type { HttpMethod, HttpRequestOptions } from "./http-types";
import { buildRequestOptions } from "./http-utils";
import { toJsonWire } from "./json-wire";
import {
	outboundRequestDurationSeconds,
	outboundRequestsInFlight,
	outboundRequestsTotal,
} from "./outbound-metrics";

const DEFAULT_TIMEOUT_MS = 10_000 as DurationMs;

/** URL of `path` on a service: its DNS name (compose service, K8s Service) on HTTPS port 3000 (ADR-0072). */
export function serviceUrl(name: ServiceInstanceName, path: string): URLString {
	return URLString.of(`https://${name}:3000${path}`);
}

interface RequestContext<TResponse> {
	method: HttpMethod;
	urlStr: URLString;
	body?: unknown;
	options?: HttpRequestOptions;
	schema?: z.ZodType<TResponse>;
}

/**
 * A typed response needs its schema: the body is validated at this trust
 * boundary instead of being cast by every caller. Untyped calls get `void`.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: matches the `void` default of the methods below
type SchemaArg<TResponse> = [TResponse] extends [void]
	? [schema?: z.ZodType<TResponse>]
	: [schema: z.ZodType<TResponse>];

/** Outbound HTTP client: holds the TLS paths, retries each call within its timeout. */
export class HttpClient {
	constructor(private readonly _tlsPaths?: Partial<TlsPaths>) {
		// Read once now: a missing file fails at construction, not at the first call.
		loadTlsPemBundleSync(_tlsPaths);
	}

	get<TResponse = void>(
		url: URLString,
		options?: HttpRequestOptions,
		...[schema]: SchemaArg<TResponse>
	): Promise<TResponse | undefined> {
		return this._request({
			method: "GET",
			urlStr: url,
			options,
			schema,
		});
	}

	post<TResponse = void>(
		url: URLString,
		body?: unknown,
		options?: HttpRequestOptions,
		...[schema]: SchemaArg<TResponse>
	): Promise<TResponse | undefined> {
		return this._request({
			method: "POST",
			urlStr: url,
			body,
			options,
			schema,
		});
	}

	static createWithTls(certPaths: TlsPaths): HttpClient {
		return new HttpClient(certPaths);
	}

	private async _request<TResponse>(
		context: RequestContext<TResponse>
	): Promise<TResponse | undefined> {
		// key/cert/bundle come from loadTlsPemBundleSync: cached, files re-stat'd every 5 s (SVID rotation, ADR-0011).
		const tls = loadTlsPemBundleSync(this._tlsPaths);
		const retryCount = context.options?.retryCount ?? DEFAULT_RETRY_COUNT;

		for (let attempt = 0; ; attempt++) {
			try {
				return await this._send(context, tls);
			} catch (error) {
				const lastError =
					error instanceof Error ? error : new Error(String(error));
				if (context.options?.signal?.aborted) {
					throw lastError;
				}
				const idempotent =
					context.options?.idempotent ?? context.method !== "POST";
				const retryable = idempotent
					? shouldRetry(lastError)
					: isConnectionRefused(lastError);
				if (attempt < retryCount && retryable) {
					await sleep(computeRetryDelay(attempt));
					continue;
				}
				throw lastError;
			}
		}
	}

	private _send<TResponse>(
		context: RequestContext<TResponse>,
		tls: Partial<TlsPemBundle>
	): Promise<TResponse | undefined> {
		const timeoutMs = context.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const requestOptions = {
			...buildRequestOptions(context.method, new URL(context.urlStr), {
				...context.options,
				...tls,
			}),
			signal: context.options?.signal,
		};
		const service = (requestOptions.hostname ?? "unknown").replace(
			/\.\w+$/,
			""
		);
		const method = context.method;

		outboundRequestsInFlight.inc({ service });
		const end = outboundRequestDurationSeconds.startTimer({ service, method });
		const done = (status: string) => {
			end();
			outboundRequestsTotal.inc({ service, method, status });
			outboundRequestsInFlight.dec({ service });
		};

		return new Promise<TResponse | undefined>((resolve, reject) => {
			const req = https.request(requestOptions, (res) => {
				done(String(res.statusCode ?? 0));
				collectResponseBody({
					res,
					method,
					urlStr: context.urlStr,
					schema: context.schema,
				}).then(resolve, reject);
			});

			req.on("error", (err) => {
				done("error");
				reject(err);
			});
			// Total deadline, not the socket idle timeout: a slow trickle must not defeat it.
			const timer = setTimeout(() => {
				req.destroy();
				reject(
					createHttpClientTimeoutError(
						`Request timed out after ${timeoutMs}ms`,
						timeoutMs
					)
				);
			}, timeoutMs);
			req.on("close", () => clearTimeout(timer));

			if (context.body) {
				req.write(JSON.stringify(context.body, toJsonWire));
			}
			req.end();
		});
	}
}
