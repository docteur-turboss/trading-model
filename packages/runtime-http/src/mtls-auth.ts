import type { TLSSocket } from "node:tls";
import {
	HTTP_STATUS,
	type HttpStatusCode,
} from "@trading-model/contracts/http-status";
import type { ClientIdentity } from "@trading-model/primitives/primitives/auth-ids";
import { catchSync } from "./catch-error";
import { mtlsDenialsTotal } from "./outbound-metrics";
import { sendResponse } from "./response-exception";
import { extractCanonicalServiceName, parseSpiffeId } from "./spiffe";

declare global {
	namespace Express {
		interface Request {
			/** Logical client identity extracted from the mTLS client certificate. */
			clientIdentity: ClientIdentity;
		}
	}
}

const SPIFFE_URI = /spiffe:\/\/[^\s,]+/;

/** Counts the denial under its `code` and throws the response sent to the caller. */
export function deny(
	code: string,
	status: HttpStatusCode,
	body: Record<string, unknown>
): never {
	mtlsDenialsTotal.inc({ reason: code });
	throw sendResponse(body, status);
}

/**
 * Rejects a request without an authorized TLS client certificate carrying a
 * SPIFFE identity; sets `req.clientIdentity` otherwise.
 */
export const MTLSAuthMiddleware = catchSync((req, _res, next) => {
	const socket = req.socket as TLSSocket;
	if (typeof socket?.getPeerCertificate !== "function") {
		deny("non_tls", HTTP_STATUS.FORBIDDEN, {
			error: "Non-TLS connection rejected",
			reason: "mTLS authentication requires a TLS socket",
		});
	}
	if (!socket.authorized) {
		deny("unauthorized_handshake", HTTP_STATUS.FORBIDDEN, {
			error: "mTLS authorization failed",
			reason: socket.authorizationError,
		});
	}
	const cert = socket.getPeerCertificate();
	if (!cert || Object.keys(cert).length === 0) {
		deny("no_client_certificate", HTTP_STATUS.UNAUTHORIZED, {
			error: "Client certificate required",
		});
	}

	// Only a SPIFFE URI SAN in the namespace of this service's own SVID counts.
	const spiffeId = String(cert.subjectaltname ?? "").match(SPIFFE_URI)?.[0];
	const own = socket.getCertificate?.() as { subjectaltname?: string } | null;
	const ownId = own?.subjectaltname?.match(SPIFFE_URI)?.[0];
	const namespace = ownId ? parseSpiffeId(ownId)?.namespace : undefined;
	if (!(namespace && extractCanonicalServiceName(spiffeId ?? "", namespace))) {
		deny("identity_unresolved", HTTP_STATUS.UNAUTHORIZED, {
			error: "Client identity could not be resolved",
			reason:
				"Certificate has no SPIFFE SAN of this trust domain and namespace",
		});
	}

	req.clientIdentity = spiffeId as ClientIdentity;
	next();
});
