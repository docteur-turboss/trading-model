import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { ServiceId } from "@trading-model/primitives/primitives";
import {
	type ResponseObject,
	sendResponse,
} from "@trading-model/runtime-http/response-exception";
import type { Request } from "express";
import {
	type ProxyDeps,
	ProxyOverloadedError,
	UpstreamResponseTooLargeError,
	UpstreamTimeoutError,
} from "../domain/ports/gateway.port";

interface ProxyContext {
	serviceName: ServiceId;
	majorVersion: number;
	path: string;
}

/** The only upstream headers given back to the client, besides `content-type`. */
const RELAYED_HEADERS = ["retry-after", "cache-control"];

/** Forwards the request to its service and relays the answer, or a sanitized error. */
export async function proxy(
	req: Request,
	ctx: ProxyContext,
	{ forward, observeDuration }: ProxyDeps
): Promise<ResponseObject> {
	const start = performance.now();
	let response: ResponseObject;
	try {
		const result = await forward({
			req,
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
		const hasRelayed = Object.keys(relayed).length > 0;
		const { status, body } = result;
		// Relayed as received: no parse, no re-serialization.
		response = {
			...sendResponse(body, status),
			contentType: type,
			...(hasRelayed && { headers: relayed }),
		};
	} catch (err: unknown) {
		response = errorResponse(err, ctx);
	}
	observeDuration(
		{ service: ctx.serviceName, status: String(response.status) },
		(performance.now() - start) / 1000
	);
	return response;
}

function errorResponse(err: unknown, ctx: ProxyContext): ResponseObject {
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
