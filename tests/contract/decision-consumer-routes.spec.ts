import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import { decideOnLastBar } from "@trading-model/model-runtime/replay";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { ResponseProtocol } from "@trading-model/runtime-http/response-protocol";
import express, { Router } from "express";
import { RiskClient } from "../../services/decision-consumer/src/adapters/outbound/risk-client";
import { createDecisionTick } from "../../services/decision-consumer/src/application/decide";
import { RISK_API } from "../../services/risk-execution/src/adapters/inbound/api-routes";
import { createHandlers } from "../../services/risk-execution/src/adapters/inbound/handlers";
import { PaperBroker } from "../../services/risk-execution/src/adapters/outbound/paper-broker";
import { RiskExecution } from "../../services/risk-execution/src/application/risk-execution";
import { RiskLimits } from "../../services/risk-execution/src/domain/limits";
import { newState } from "../../services/risk-execution/src/domain/state";

/**
 * Intent contract: decision-consumer's `RiskClient` → risk-execution's
 * `POST /intents` (ADR-0087). Real client, real route, real handlers and
 * service; only the mTLS transport (the caller identity is a header) and the
 * stores and market feed are replaced.
 */

// The model's forward pass is not the contract: the decision is given.
jest.mock("@trading-model/model-runtime/replay", () => ({
	decideOnLastBar: jest.fn(),
}));
jest.mock("@trading-model/primitives/service-identity", () => ({
	HostPort: { toAddress: () => "risk:3000" },
}));

let baseUrl = "";
const post = (caller: string, body: unknown) =>
	fetch(`${baseUrl}/intents`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-caller": caller },
		body: JSON.stringify(body),
	});
const read = (caller: string, symbol: string) =>
	fetch(`${baseUrl}/positions/${symbol}`, { headers: { "x-caller": caller } });
jest.mock("@trading-model/runtime-http/http-client", () => ({
	HttpClient: {
		createWithTls: () => ({
			get: async (url: string, _o: unknown, schema: any) => {
				const res = await read("decision-consumer", url.split("/").pop() ?? "");
				if (!res.ok) {
					throw new Error(`${res.status}`);
				}
				return schema.parse(await res.json());
			},
			post: async (_url: string, body: unknown, _o: unknown, schema: any) => {
				const res = await post("decision-consumer", body);
				if (!res.ok) {
					throw new Error(`${res.status}`);
				}
				return schema.parse(await res.json());
			},
		}),
	},
}));

class Memory<T> {
	value: T | null = null;
	async load() {
		return this.value;
	}
	async save(state: T) {
		this.value = JSON.parse(JSON.stringify(state)) as T;
	}
}

// 01:45 UTC: the daily bar of the day before is in (collected at 01:30).
const NOW = Date.UTC(2026, 10, 26, 1, 45);
const DAY_MS = 86_400_000;
const LIMITS = RiskLimits.parse({
	allocatedCapital: 100_000,
	instruments: { BTCUSDT: { maxQuantity: 0.1 } },
});
const INTENT = {
	decisionId: "BTCUSDT:1",
	symbol: "BTCUSDT",
	side: "buy" as const,
	quantity: 0.01,
	referencePrice: 60_000,
	referenceAt: NOW,
	model: { symbol: "BTCUSDT", version: "v1" },
};

const WEIGHTS = new Uint8Array(8);
const MANIFEST = {
	...INTENT.model,
	weights: {
		sha256: createHash("sha256").update(WEIGHTS).digest("hex"),
		length: 2,
	},
	genome: {
		network: { inputDim: FEATURE_DIM + AGENT_STATE_DIM },
		rl: { horizon: {} },
	},
	admission: { admissible: true },
	replay: { intervalMs: DAY_MS, simulator: { initialCash: 1_000_000 } },
};

/** risk-execution's clock: a test moves it to a bar of its own (one order per symbol and bar). */
let clock = NOW;

const FIND = async () => ({ host: "risk", port: 3000 }) as never;

describe("intent contract: decision-consumer → risk-execution", () => {
	let server: Server;

	beforeAll(async () => {
		const store = new Memory<never>();
		store.value = newState(LIMITS.allocatedCapital, NOW) as never;
		const risk = new RiskExecution({
			limits: LIMITS,
			broker: new PaperBroker(new Memory<never>(), 100_000),
			store,
			admission: { admission: async () => ({ admissible: true }) },
			prices: {
				latest: async () => ({ BTCUSDT: { price: 60_000, at: clock } }),
			},
			mode: "paper",
			ownerActor: "owner",
			emit: () => undefined,
			now: () => clock,
		});
		await risk.start();
		const handlers = createHandlers(risk, () => undefined);
		const router = Router();
		mountRoute(router, RISK_API.intent, handlers.intent);
		mountRoute(router, RISK_API.position, handlers.position);
		const app = express();
		app.use(express.json());
		app.use((req, _res, next) => {
			(req as unknown as { clientIdentity: string }).clientIdentity =
				`spiffe://trading-model.local/ns/trading-model/sa/${req.header("x-caller")}`;
			next();
		});
		app.use(router);
		app.use(ResponseProtocol);
		await new Promise<void>((resolve) => {
			server = app.listen(0, "127.0.0.1", resolve);
		});
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	it("accepts the intent of the consumer, and the same decision twice makes one order", async () => {
		const client = new RiskClient({} as never, FIND);
		const first = await client.send(INTENT);
		const again = await client.send(INTENT);
		expect(first.status).not.toBe("rejected");
		expect(again.clientOrderId).toBe(first.clientOrderId);
	});

	it("reads the real position: the fill of the intent, 0 when flat, 403 for any other identity", async () => {
		const client = new RiskClient({} as never, FIND);
		expect(await client.position("BTCUSDT")).toBeCloseTo(INTENT.quantity);
		expect(await client.position("ETHUSDT")).toBe(0);
		for (const caller of ["api-gateway", "model-evaluator", "risk-execution"]) {
			expect((await read(caller, "BTCUSDT")).status).toBe(403);
		}
	});

	it("answers a rejection as a result with its reason code", async () => {
		const result = await new RiskClient({} as never, FIND).send({
			...INTENT,
			decisionId: "BTCUSDT:2",
			quantity: 5,
		});
		expect(result.status).toBe("rejected");
		expect(result.reason).toEqual(expect.any(String));
	});

	it("accepts a daily model at 01:45 UTC for the bar of the day before, and a second version of it on that bar is a duplicate", async () => {
		const bar = Date.UTC(2026, 10, 25);
		// v1 sells (a buy would fall in the duplicate window of the first test, frozen clock),
		// sized on the 0.01 held after that first test; v2 then aims at another position.
		for (const position of [0, 0.02]) {
			jest.mocked(decideOnLastBar).mockReturnValueOnce({
				barTimestamp: bar,
				price: 60_000,
				position,
			});
		}
		const results: { status: string; reason?: string }[] = [];
		const client = new RiskClient({} as never, FIND);
		// One consumer per version, as the two pods of a rollout.
		const tickOf = (version: string) =>
			createDecisionTick({
				promoted: [{ ...INTENT.model, version }],
				trainer: {
					manifest: async () => ({ ...MANIFEST, version }) as never,
					weights: async () => ({ bytes: WEIGHTS }),
				},
				scraper: { candles: async () => [{} as never] },
				risk: {
					position: (symbol) => client.position(symbol),
					send: async (intent) => {
						const result = await client.send(intent);
						results.push(result);
						return result;
					},
				},
				audit: { promotionLoaded: async () => undefined },
				windowBars: 50,
				allocatedCapital: 1_000_000,
				orderLimits: {
					orderNotionalPct: 1,
					priceBandPct: 0.01,
					maxQuantity: {},
				},
				now: () => NOW,
			});
		await tickOf("v1")();
		await tickOf("v2")();
		expect(results).toHaveLength(2);
		expect(results[0].status).not.toBe("rejected");
		expect(results[1].reason).toBe("duplicate_client_order_id");
	});

	// The market (60 000) can sit up to band / (1 - band) above the decision price: risk-execution checks the market.
	it.each([
		["a band above the decision price (buy)", 59_401, 0, 0.15],
		["at the decision price (full close)", 60_000, 1, 0],
	])(
		"splits a gap above the per-order cap into orders risk-execution accepts, market %s",
		async (_case, price, day, position) => {
			clock = NOW + (day + 1) * DAY_MS;
			jest.mocked(decideOnLastBar).mockReturnValueOnce({
				barTimestamp: Date.UTC(2026, 10, 26 + day),
				price,
				position,
			});
			const client = new RiskClient({} as never, FIND);
			const results: { status: string }[] = [];
			await createDecisionTick({
				promoted: [{ ...INTENT.model, version: "v3" }],
				trainer: {
					manifest: async () => ({ ...MANIFEST, version: "v3" }) as never,
					weights: async () => ({ bytes: WEIGHTS }),
				},
				scraper: { candles: async () => [{} as never] },
				risk: {
					position: (symbol) => client.position(symbol),
					send: async (intent) => {
						const result = await client.send(intent);
						results.push(result);
						return result;
					},
				},
				audit: { promotionLoaded: async () => undefined },
				windowBars: 50,
				allocatedCapital: LIMITS.allocatedCapital,
				orderLimits: {
					orderNotionalPct: LIMITS.orderNotionalPct,
					priceBandPct: LIMITS.priceBandPct,
					maxQuantity: { BTCUSDT: LIMITS.instruments.BTCUSDT.maxQuantity },
				},
				now: () => clock,
			})();
			// 0.15 BTC is 9 000 USDT: over the 5 000 per-order cap, so two orders.
			expect(results.map((r) => r.status)).toEqual(["filled", "filled"]);
			expect(await client.position("BTCUSDT")).toBeCloseTo(position);
		}
	);

	it("refuses any other identity with a 403", async () => {
		for (const caller of ["api-gateway", "model-evaluator", "risk-execution"]) {
			expect((await post(caller, INTENT)).status).toBe(403);
		}
	});
});
