import { describe, expect, it, jest } from "@jest/globals";
import type { Request, Response } from "express";
import { MTLSAuthMiddleware } from "../../src/mtls-auth";
import { mtlsDenialsTotal } from "../../src/mtls-metrics";

const svid = (ns: string, sa: string) =>
	`URI:spiffe://trading-model.local/ns/${ns}/sa/${sa}`;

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
	it("should set the canonical caller of a peer in our namespace", async () => {
		const { req, next } = await run(
			withSan(`DNS:x, ${svid("prod", "risk-execution")}`)
		);

		expect(req.callerService).toBe("risk-execution");
		expect(next).toHaveBeenCalledWith();
	});

	const unresolved = "identity_unresolved";

	const noSpiffe = {
		error: "Client identity could not be resolved",
		reason: "Certificate has no SPIFFE SAN of this trust domain and namespace",
	};

	it.each([
		[
			"a non-TLS socket",
			{},
			403,
			"non_tls",
			{
				error: "Non-TLS connection rejected",
				reason: "mTLS authentication requires a TLS socket",
			},
		],
		[
			"a bad handshake",
			{ ...tlsSocket({}, false), authorizationError: "CERT_EXPIRED" },
			403,
			"unauthorized_handshake",
			{ error: "mTLS authorization failed", reason: "CERT_EXPIRED" },
		],
		[
			"no client certificate",
			tlsSocket({}),
			401,
			"no_client_certificate",
			{ error: "Client certificate required" },
		],
		[
			"a CN only",
			tlsSocket({ subject: { CN: "x" } }),
			401,
			unresolved,
			noSpiffe,
		],
		[
			"a non-SPIFFE SAN",
			withSan("DNS:risk-execution"),
			401,
			unresolved,
			noSpiffe,
		],
		[
			"another namespace",
			withSan(svid("autre", "api-gateway")),
			401,
			unresolved,
			noSpiffe,
		],
	])(
		"should reject and count %s",
		async (_case, socket, status, reason, body) => {
			const before = await countDenial(reason);

			const { next } = await run(socket);

			expect(next).toHaveBeenCalledTimes(1);
			expect(next).toHaveBeenCalledWith(
				expect.objectContaining({ status, data: body })
			);
			expect(await countDenial(reason)).toBe(before + 1);
		}
	);
});

describe("mtlsDenialsTotal", () => {
	it("exposes all 7 reasons after import", async () => {
		const values = (await mtlsDenialsTotal.get()).values;
		expect(values.map((v) => v.labels.reason).sort()).toEqual([
			"caller_not_allowed",
			"identity_unresolved",
			"no_client_certificate",
			"no_policy",
			"non_tls",
			"unauthenticated",
			"unauthorized_handshake",
		]);
	});
});
