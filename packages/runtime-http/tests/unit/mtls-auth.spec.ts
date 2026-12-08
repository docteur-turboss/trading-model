import { describe, expect, it, jest } from "@jest/globals";
import type { Request, Response } from "express";
import { MTLSAuthMiddleware } from "../../src/mtls-auth";
import { mtlsDenialsTotal } from "../../src/outbound-metrics";

const svid = (ns: string, sa: string, td = "trading-model.local") =>
	`URI:spiffe://${td}/ns/${ns}/sa/${sa}`;

const tlsSocket = (peer: unknown, authorized = true) => ({
	authorized,
	getPeerCertificate: () => peer,
	getCertificate: () => ({ subjectaltname: svid("prod", "me") }),
});
const withSan = (subjectaltname: string) => tlsSocket({ subjectaltname });

async function run(socket: unknown) {
	const req = { socket } as Request;
	const next = jest.fn<(...args: any[]) => any>();
	await MTLSAuthMiddleware(req, {} as Response, next);
	return { req, next };
}

const countDenial = async (reason: string) =>
	(await mtlsDenialsTotal.get()).values.find((v) => v.labels.reason === reason)
		?.value ?? 0;

describe("MTLSAuthMiddleware", () => {
	it("should extract the SPIFFE ID of a peer in our namespace", async () => {
		const { req, next } = await run(
			withSan(`DNS:x, ${svid("prod", "risk-execution")}`)
		);

		expect(req.clientIdentity).toBe(
			"spiffe://trading-model.local/ns/prod/sa/risk-execution"
		);
		expect(next).toHaveBeenCalledWith();
	});

	const unresolved = "identity_unresolved";

	it.each([
		["a non-TLS socket", {}, 403, "non_tls"],
		["a bad handshake", tlsSocket({}, false), 403, "unauthorized_handshake"],
		["no client certificate", tlsSocket({}), 401, "no_client_certificate"],
		["a CN only", tlsSocket({ subject: { CN: "x" } }), 401, unresolved],
		["a non-SPIFFE SAN", withSan("DNS:risk-execution"), 401, unresolved],
		[
			"another trust domain",
			withSan(svid("prod", "api-gateway", "other.domain")),
			401,
			unresolved,
		],
		[
			"another namespace",
			withSan(svid("autre", "api-gateway")),
			401,
			unresolved,
		],
	])("should reject and count %s", async (_case, socket, status, reason) => {
		const before = await countDenial(reason);

		const { next } = await run(socket);

		expect(next).toHaveBeenCalledTimes(1);
		expect(next).toHaveBeenCalledWith(expect.objectContaining({ status }));
		expect(await countDenial(reason)).toBe(before + 1);
	});
});

describe("mtlsDenialsTotal", () => {
	it("exposes all 9 reasons after import", async () => {
		const values = (await mtlsDenialsTotal.get()).values;
		expect(values.map((v) => v.labels.reason).sort()).toEqual([
			"caller_not_allowed",
			"caller_unresolved",
			"identity_unresolved",
			"no_client_certificate",
			"no_policy",
			"non_tls",
			"publisher_not_allowed",
			"unauthenticated",
			"unauthorized_handshake",
		]);
	});
});
