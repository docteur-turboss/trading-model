import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { ResolvedEndpoint } from "@trading-model/contracts/wire/service-resolver.types";
import type { ServiceId } from "@trading-model/primitives/primitives";
import { HostPort } from "@trading-model/primitives/service-identity";
import {
	type ResponseObject,
	sendResponse,
} from "@trading-model/runtime-http/response-exception";
import type { Request } from "express";
import {
	type ProxyDeps,
	ProxyOverloadedError,
	type ResponseCachePort,
	UpstreamResponseTooLargeError,
	UpstreamTimeoutError,
} from "../domain/ports/gateway.port";

interface ProxyContext {
	serviceName: ServiceId;
	majorVersion: number;
	cacheKey: string;
	path: string;
}

/** The only upstream headers given back to the client, besides `content-type`. */
const RELAYED_HEADERS = ["retry-after", "cache-control"];

export async function proxyAndCache(
	req: Request,
	target: ResolvedEndpoint,
	ctx: ProxyContext,
	{ forward, cache, observeDuration }: ProxyDeps
): Promise<ResponseObject> {
	const start = performance.now();
	let response: ResponseObject;
	try {
		const result = await forward({
			req,
			target,
			path: ctx.path,
			serviceName: ctx.serviceName,
		});
		const contentType = result.headers?.["content-type"];
		const type = typeof contentType === "string" ? contentType : undefined;
		const relayed: Record<string, string> = {};
		for (const name of RELAYED_HEADERS) {
			const value = result.headers?.[name];
			if (typeof value === "string") {
				relayed[name] = value;
			}
		}
		// An answer carrying them is not cached: a replay would repeat a stale directive.
		const hasRelayed = Object.keys(relayed).length > 0;
		const { status, body } = result;
		if (
			!hasRelayed &&
			req.method === "GET" &&
			status === HTTP_STATUS.OK &&
			/json/i.test(type ?? "")
		) {
			cache.set(ctx.cacheKey, { data: body, status, chars: body.length });
		}
		// Relayed as received: no parse, no re-serialization.
		response = {
			...sendResponse(body, status),
			contentType: type,
			...(hasRelayed && { headers: relayed }),
		};
	} catch (err: unknown) {
		response = errorResponse(err, ctx, target);
	}
	observeDuration(
		{ service: ctx.serviceName, status: String(response.status) },
		(performance.now() - start) / 1000
	);
	return response;
}

function errorResponse(
	err: unknown,
	ctx: ProxyContext,
	target: ResolvedEndpoint
): ResponseObject {
	if (err instanceof UpstreamResponseTooLargeError) {
		getLogger().warn("Upstream response too large", {
			context: {
				serviceName: ctx.serviceName,
				path: ctx.path,
				maxBytes: err.maxBytes,
			},
		});
		return sendResponse(
			{ error: "Upstream response too large" },
			HTTP_STATUS.BAD_GATEWAY
		);
	}
	const message = err instanceof Error ? err.message : "Unknown error";
	getLogger().error("Proxy error", {
		context: {
			serviceName: ctx.serviceName,
			majorVersion: ctx.majorVersion,
			target: HostPort.toAddress(target),
			error: message,
		},
	});
	// The cause stays in the log: returned to the client, connection errors
	// would map the internal network.
	if (err instanceof ProxyOverloadedError) {
		return {
			...sendResponse(
				{ error: "Gateway overloaded" },
				HTTP_STATUS.SERVICE_UNAVAILABLE
			),
			headers: { "Retry-After": "1" },
		};
	}
	if (err instanceof UpstreamTimeoutError) {
		return sendResponse(
			{ error: "Upstream timeout" },
			HTTP_STATUS.GATEWAY_TIMEOUT
		);
	}
	return sendResponse(
		{ error: "Service unavailable" },
		HTTP_STATUS.SERVICE_UNAVAILABLE
	);
}

export function tryServeFromCache(
	method: string,
	cacheKey: string,
	cache: ResponseCachePort,
	countLookup: (result: "hit" | "miss") => void
): ResponseObject | null {
	if (method !== "GET") {
		return null;
	}
	const cached = cache.get(cacheKey);
	countLookup(cached ? "hit" : "miss");
	if (!cached) {
		return null;
	}
	return sendResponse(cached.data, cached.status);
}
