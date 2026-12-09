import type { TLSSocket } from "node:tls";
import type { ClientIdentity } from "@trading-model/primitives/primitives/auth-ids";
import { catchSync } from "./catch-error";
import { mtlsDenialsTotal } from "./outbound-metrics";
import { ResponseException } from "./response-exception";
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

/**
 * Rejects a request without an authorized TLS client certificate carrying a
 * SPIFFE identity; sets `req.clientIdentity` otherwise.
 */
export const MTLSAuthMiddleware = catchSync((req, _res, next) => {
	const socket = req.socket as TLSSocket;
	if (typeof socket?.getPeerCertificate !== "function") {
		mtlsDenialsTotal.inc({ reason: "non_tls" });
		throw ResponseException({
			error: "Non-TLS connection rejected",
			reason: "mTLS authentication requires a TLS socket",
		}).forbidden();
	}
	if (!socket.authorized) {
		mtlsDenialsTotal.inc({ reason: "unauthorized_handshake" });
		throw ResponseException({
			error: "mTLS authorization failed",
			reason: socket.authorizationError,
		}).forbidden();
	}
	const cert = socket.getPeerCertificate();
	if (!cert || Object.keys(cert).length === 0) {
		mtlsDenialsTotal.inc({ reason: "no_client_certificate" });
		throw ResponseException({
			error: "Client certificate required",
		}).unauthorized();
	}

	// Only a SPIFFE URI SAN in the namespace of this service's own SVID counts.
	const spiffeId = String(cert.subjectaltname ?? "").match(SPIFFE_URI)?.[0];
	const own = socket.getCertificate?.() as { subjectaltname?: string } | null;
	const ownId = own?.subjectaltname?.match(SPIFFE_URI)?.[0];
	const namespace = ownId ? parseSpiffeId(ownId)?.namespace : undefined;
	if (!(namespace && extractCanonicalServiceName(spiffeId ?? "", namespace))) {
		mtlsDenialsTotal.inc({ reason: "identity_unresolved" });
		throw ResponseException({
			error: "Client identity could not be resolved",
			reason:
				"Certificate has no SPIFFE SAN of this trust domain and namespace",
		}).unauthorized();
	}

	req.clientIdentity = spiffeId as ClientIdentity;
	next();
});
