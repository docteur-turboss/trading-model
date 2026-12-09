import https from "node:https";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { CircuitState } from "@trading-model/primitives/circuit-state";
import {
	type DurationMs,
	Hostname,
	type URLString,
} from "@trading-model/primitives/primitives";
import { parseServiceName } from "@trading-model/primitives/service-instance-name";
import { sleep } from "@trading-model/primitives/sleep";
import type { z } from "zod";
import {
	CircuitStateMachine,
	DEFAULT_CIRCUIT_CONFIG,
} from "./circuit-state-machine";
import type { TlsPaths, TlsPemBundle } from "./config/tls-paths";
import {
	computeRetryDelay,
	createHttpClientError,
	createHttpClientTimeoutError,
	DEFAULT_RETRY_COUNT,
	isConnectionRefused,
	isTargetAnswer,
	shouldRetry,
} from "./http-client-errors";
import { collectResponseBody } from "./http-response";
import { loadTlsPemBundleSync } from "./http-tls-loader";
import type { HttpMethod, HttpRequestOptions } from "./http-types";
import { buildRequestOptions } from "./http-utils";
import { toJsonWire } from "./json-wire";
import {
	circuitBreakerRejectionsTotal,
	outboundRequestDurationSeconds,
	outboundRequestsInFlight,
	outboundRequestsTotal,
} from "./outbound-metrics";

const DEFAULT_TIMEOUT_MS = 10_000 as DurationMs;

const circuits = new Map<string, CircuitStateMachine>();

/** One circuit per target, shared by every HttpClient of the process. */
function circuit(key: string): CircuitStateMachine {
	let machine = circuits.get(key);
	if (!machine) {
		machine = new CircuitStateMachine(DEFAULT_CIRCUIT_CONFIG);
		circuits.set(key, machine);
	}
	return machine;
}

/** Circuit key of a call (its service name, else its hostname); throws while that circuit is open. */
function admit(urlStr: URLString, options?: HttpRequestOptions): string {
	const hostname = Hostname.of(new URL(urlStr).hostname);
	const serviceName = options?.serviceName
		? parseServiceName(options.serviceName)
		: undefined;
	const key = serviceName ?? hostname;
	if (circuit(key).check() === CircuitState.OPEN) {
		circuitBreakerRejectionsTotal.inc({
			target: key,
			kind: serviceName ? "service" : "hostname",
		});
		throw createHttpClientError(
			serviceName
				? `Circuit breaker open for service ${serviceName}`
				: `Circuit breaker open for ${hostname}`,
			HTTP_STATUS.SERVICE_UNAVAILABLE
		);
	}
	return key;
}

/** A 4xx answer proves the target is up: only unavailability opens the circuit. */
function recordFailure(key: string, error: Error): void {
	if (isTargetAnswer(error)) {
		circuit(key).recordSuccess();
	} else {
		circuit(key).recordFailure();
	}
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

/** Outbound HTTP client: holds the TLS paths, retries and records each outcome in the shared circuit. */
export class HttpClient {
	private readonly _tlsPaths?: Partial<TlsPaths>;

	constructor(tlsConfig?: Partial<TlsPaths>) {
		this._tlsPaths = tlsConfig;
		// Read once now: a missing file fails at construction, not at the first call.
		loadTlsPemBundleSync(tlsConfig);
	}

	get<TResponse = void>(
		url: URLString,
		options?: HttpRequestOptions,
		...[schema]: SchemaArg<TResponse>
	): Promise<TResponse | undefined> {
		return this._request({
			method: "GET" as HttpMethod,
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
			method: "POST" as HttpMethod,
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
		let key = admit(context.urlStr, context.options);
		// key/cert/bundle come from loadTlsPemBundleSync: cached, files re-stat'd every 5 s (SVID rotation, ADR-0011).
		const tls = loadTlsPemBundleSync(this._tlsPaths);
		const retryCount = context.options?.retryCount ?? DEFAULT_RETRY_COUNT;

		for (let attempt = 0; attempt <= retryCount; attempt++) {
			if (attempt > 0) {
				// Every failed attempt counts in the circuit: stop once it opens.
				key = admit(context.urlStr, context.options);
			}
			try {
				const result = await this._send(context, tls);
				circuit(key).recordSuccess();
				return result;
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
				recordFailure(key, lastError);
				if (attempt < retryCount && retryable) {
					await sleep(computeRetryDelay(attempt));
					continue;
				}
				throw lastError;
			}
		}
		// Only reached with a negative retryCount: no attempt at all.
		throw new Error("Request failed");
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
