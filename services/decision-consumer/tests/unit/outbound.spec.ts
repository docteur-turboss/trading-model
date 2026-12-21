import { randomUUID } from "node:crypto";
import { describe, expect, it, jest } from "@jest/globals";
import { CorrelationId } from "@trading-model/primitives/primitives";
import { runWithCorrelationId } from "@trading-model/runtime-http/correlation-id";

const post = jest.fn<(...args: any[]) => any>();
const get = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/http-client", () => ({
	serviceUrl: (name: string, path: string) => `https://${name}:3000${path}`,
	HttpClient: { createWithTls: () => ({ post, get }) },
}));

import { PromotionAudit } from "../../src/adapters/outbound/promotion-audit";
import { RiskClient } from "../../src/adapters/outbound/risk-client";

const client = new RiskClient({} as never);

const INTENT = {
	decisionId: "d",
	symbol: "BTCUSDT",
	side: "buy" as const,
	quantity: 1,
	referencePrice: 1,
	referenceAt: 1,
	model: { symbol: "BTCUSDT", version: "v1" },
};

describe("RiskClient", () => {
	it("posts the intent to /intents and returns the result", async () => {
		post.mockResolvedValueOnce({ status: "accepted", clientOrderId: "o" });
		expect((await client.send(INTENT)).status).toBe("accepted");
		expect(post.mock.calls[0][0]).toBe("https://risk-execution:3000/intents");
		expect(post.mock.calls[0][2]).toMatchObject({
			retryCount: 0,
			timeoutMs: 5_000,
		});
	});

	it("reads the real position from /positions/:symbol", async () => {
		get.mockResolvedValueOnce({ symbol: "BTCUSDT", quantity: 0.5 });
		expect(await client.position("BTCUSDT")).toMatchObject({ quantity: 0.5 });
		expect(get.mock.calls[0][0]).toBe(
			"https://risk-execution:3000/positions/BTCUSDT"
		);
		expect(get.mock.calls[0][1]).toMatchObject({
			retryCount: 1,
			timeoutMs: 2_000,
		});
	});

	it("reads a float residue as flat and refuses a real short", async () => {
		get.mockResolvedValueOnce({ symbol: "BTCUSDT", quantity: -2.78e-17 });
		expect(await client.position("BTCUSDT")).toMatchObject({ quantity: 0 });
		const schema = get.mock.calls[0][2];
		expect(
			schema.safeParse({ quantity: -2.78e-17, openBuy: 0, openSell: 0 }).success
		).toBe(true);
		expect(schema.safeParse({ quantity: -1e-6 }).success).toBe(false);
	});

	it("throws on an empty answer and on a malformed intent", async () => {
		post.mockResolvedValueOnce(undefined);
		get.mockResolvedValueOnce(undefined);
		await expect(client.send(INTENT)).rejects.toThrow(/Empty/);
		await expect(client.position("BTCUSDT")).rejects.toThrow(/Empty/);
		await expect(client.send({ ...INTENT, quantity: 0 })).rejects.toThrow();
	});
});

it("PromotionAudit posts decision.promotion.loaded on the bus", async () => {
	const publish = jest.fn<(...args: any[]) => any>();
	const fields = { symbol: "BTCUSDT", version: "v1", sha256: "a".repeat(64) };
	await new PromotionAudit({ publish } as never).promotionLoaded(fields);
	expect(publish).toHaveBeenCalledWith("decision.promotion.loaded", fields, {
		requireSubscriber: true,
		correlationId: undefined,
	});
	const id = CorrelationId.of(randomUUID());
	await runWithCorrelationId(id, () =>
		new PromotionAudit({ publish } as never).promotionLoaded(fields)
	);
	expect(publish.mock.calls[1][2]).toMatchObject({ correlationId: id });
});
