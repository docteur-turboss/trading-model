import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, jest } from "@jest/globals";
import type { Request, Response } from "express";
import { createAccessGuard } from "../../src/adapters/inbound/access-guard";

const ISSUER = "https://team.example.test";
const AUD = "aud-1";
const EMAIL = "owner@example.test";
const NOW = 1_800_000_000_000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1" };
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

function token(claims: object = {}, key = privateKey, header: object = {}) {
	const body = `${b64({ alg: "RS256", kid: "k1", ...header })}.${b64({
		iss: ISSUER,
		aud: [AUD],
		email: EMAIL,
		exp: NOW / 1000 + 60,
		...claims,
	})}`;
	return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

async function status(
	jwt: string | undefined,
	config: { issuer?: string; audience?: string; email?: string } = {
		issuer: ISSUER,
		audience: AUD,
		email: EMAIL,
	},
	fetchKeys: () => Promise<{ keys: (typeof jwk)[] }> = async () => ({
		keys: [jwk],
	})
) {
	const guard = createAccessGuard(config, fetchKeys, () => NOW);
	const next = jest.fn();
	const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
	await guard(
		{ header: () => jwt } as unknown as Request,
		res as unknown as Response,
		next
	);
	return next.mock.calls.length ? 200 : res.status.mock.calls[0][0];
}

describe("access guard", () => {
	it("accepts the owner's valid token", async () => {
		expect(await status(token())).toBe(200);
	});
	it.each([
		["no token", undefined],
		["expired", token({ exp: NOW / 1000 - 1 })],
		["other audience", token({ aud: ["other"] })],
		["other issuer", token({ iss: "https://evil.test" })],
		["other person", token({ email: "x@example.test" })],
		["unknown key id", token({}, privateKey, { kid: "k2" })],
		[
			"wrong signature",
			token({}, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey),
		],
		["alg none", token({}, privateKey, { alg: "none" })],
		["garbage", "a.b.c"],
	])("refuses %s", async (_n, jwt) => {
		expect(await status(jwt)).toBe(403);
	});
	it("refuses when the keys are unreachable", async () => {
		expect(
			await status(token(), undefined, () => Promise.reject(new Error("down")))
		).toBe(403);
	});
	it.each([{}, { issuer: ISSUER, audience: AUD }])(
		"refuses everyone on incomplete config %j",
		async (config) => {
			expect(await status(token(), config)).toBe(403);
		}
	);
	it("accepts a trailing slash on the issuer and another case on the address", async () => {
		expect(
			await status(token(), {
				issuer: `${ISSUER}/`,
				audience: AUD,
				email: EMAIL.toUpperCase(),
			})
		).toBe(200);
	});
	it("reads the keys once for concurrent requests, and not again right after a failure", async () => {
		const fetchKeys = jest.fn<() => Promise<{ keys: (typeof jwk)[] }>>(() =>
			Promise.reject(new Error("down"))
		);
		const guard = createAccessGuard(
			{ issuer: ISSUER, audience: AUD, email: EMAIL },
			fetchKeys,
			() => NOW
		);
		const call = () =>
			guard(
				{ header: () => token() } as unknown as Request,
				{
					status: jest.fn().mockReturnThis(),
					json: jest.fn(),
				} as unknown as Response,
				jest.fn()
			);
		await Promise.all([call(), call(), call()]);
		await call();
		expect(fetchKeys).toHaveBeenCalledTimes(1);
	});
	it("rereads the keys for an unknown key id once the minute has passed", async () => {
		let at = NOW;
		const fetchKeys = jest.fn(async () => ({ keys: [jwk] }));
		const guard = createAccessGuard(
			{ issuer: ISSUER, audience: AUD, email: EMAIL },
			fetchKeys,
			() => at
		);
		const call = () =>
			guard(
				{
					header: () => token({}, privateKey, { kid: "k2" }),
				} as unknown as Request,
				{
					status: jest.fn().mockReturnThis(),
					json: jest.fn(),
				} as unknown as Response,
				jest.fn()
			);
		await call();
		await call();
		expect(fetchKeys).toHaveBeenCalledTimes(1);
		at += 61_000;
		await call();
		expect(fetchKeys).toHaveBeenCalledTimes(2);
	});
});
