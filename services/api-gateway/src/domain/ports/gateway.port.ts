import type { IncomingHttpHeaders } from "node:http";
import type { HttpStatusCode } from "@trading-model/contracts/http-status";

/** What the forward port reads of the inbound request (an express `Request` satisfies it). */
export interface ForwardableRequest {
	method: string;
	headers: IncomingHttpHeaders;
	body?: unknown;
	ip?: string;
	socket: { remoteAddress?: string };
	/** Name of the API key that authenticated the call, never the key. */
	apiKeyName?: string | null;
}

/** Call the forward port makes: the request, its service and the path to hit. */
export interface ProxyRequestOptions {
	req: ForwardableRequest;
	path: string;
	/** Service called by its DNS name; it must present the SVID of that name. */
	serviceName: string;
}

/** Raw upstream answer. */
export interface ProxyResult {
	status: HttpStatusCode;
	body: string;
	headers?: Record<string, string | string[] | undefined>;
}

/** Forwards a request to a resolved service and returns its raw answer. */
type ForwardRequestPort = (opts: ProxyRequestOptions) => Promise<ProxyResult>;

/**
 * The upstream answer passed PROXY_MAX_RESPONSE_BYTES: the forward port cut
 * it rather than hold it in memory (ADR-0054). The dispatcher answers 502.
 */
export class UpstreamResponseTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`Upstream response larger than ${maxBytes} bytes`);
		this.name = "UpstreamResponseTooLargeError";
	}
}

/** Too many proxied requests in flight (PROXY_MAX_CONCURRENT): the dispatcher answers 503 with Retry-After. */
export class ProxyOverloadedError extends Error {
	constructor(readonly maxConcurrent: number) {
		super(`More than ${maxConcurrent} proxied requests in flight`);
		this.name = "ProxyOverloadedError";
	}
}

/** The upstream did not finish answering within PROXY_TIMEOUT_MS: the dispatcher answers 504. */
export class UpstreamTimeoutError extends Error {
	constructor(readonly timeoutMs: number) {
		super(`Upstream did not answer within ${timeoutMs}ms`);
		this.name = "UpstreamTimeoutError";
	}
}

export interface ProxyDeps {
	forward: ForwardRequestPort;
	observeDuration(
		labels: { service: string; status: string },
		seconds: number
	): void;
}

/** Settings the adapters read, passed by the composition root (`config/env.ts` satisfies it). */
export interface GatewaySettings {
	NODE_ENV: string;
	TLS_KEY_PATH: string;
	TLS_CERT_PATH: string;
	TLS_CA_PATH: string;
	AUTH_TOKENS: string;
	RATE_LIMIT_WINDOW_MS: number;
	RATE_LIMIT_MAX: number;
	PROXY_TIMEOUT_MS: number;
	PROXY_MAX_RESPONSE_BYTES: number;
	PROXY_MAX_CONCURRENT: number;
}
