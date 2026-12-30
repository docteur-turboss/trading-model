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
import {
	DEFAULT_FEE_BPS,
	DEFAULT_SLIPPAGE_BPS,
	RiskLimits,
} from "../../services/risk-execution/src/domain/limits";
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

let baseUrl = "";
const post = (caller: string, body: unknown) =>
	fetch(`${baseUrl}/intents`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-caller": caller },
		body: JSON.stringify(body),
	});
const read = (caller: string, symbol: string) =>
	fetch(`${baseUrl}/positions/${symbol}`, { headers: { "x-caller": caller } });
const parse = async (res: Response, schema: any) => {
	if (!res.ok) {
		throw new Error(`${res.status}`);
	}
	return schema.parse(await res.json());
};
jest.mock("@trading-model/runtime-http/http-client", () => ({
	serviceUrl: (name: string, path: string) => `https://${name}:3000${path}`,
	HttpClient: {
		createWithTls: () => ({
			get: async (url: string, _o: unknown, schema: any) =>
				parse(
					await read("decision-consumer", url.split("/").pop() ?? ""),
					schema
				),
			post: async (_url: string, body: unknown, _o: unknown, schema: any) =>
				parse(await post("decision-consumer", body), schema),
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

const WEIGHTS = Buffer.alloc(8);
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

type TickOptions = Parameters<typeof createDecisionTick>[0];
/** decision-consumer's tick on model `version`, its intents sent by `client` and their results kept. */
const tickOf = (
	client: RiskClient,
	results: { status: string; reason?: string }[],
	version: string,
	options: Pick<TickOptions, "allocatedCapital" | "orderLimits" | "now">
) =>
	createDecisionTick({
		promoted: [{ ...INTENT.model, version }],
		trainer: {
			manifest: async () => ({ ...MANIFEST, version }) as never,
			weights: async () => ({ bytes: WEIGHTS }),
		},
		signals: { loadWindow: async () => [] },
		scraper: {
			candles: async () => [{} as never],
			marketRecords: async () => ({ books: [], trades: [] }),
		},
		risk: {
			position: (symbol) => client.position(symbol),
			send: async (intent) => {
				const result = await client.send(intent);
				results.push(result);
				return result;
			},
		},
		audit: {
			promotionLoaded: async () => undefined,
			allocationDecided: async () => undefined,
		},
		engine: { record: () => undefined },
		windowBars: 50,
		...options,
	});

describe("intent contract: decision-consumer → risk-execution", () => {
	let server: Server;

	beforeAll(async () => {
		const store = new Memory<never>();
		store.value = newState(LIMITS.allocatedCapital, NOW) as never;
		const risk = new RiskExecution({
			limits: LIMITS,
			broker: new PaperBroker(
				new Memory<never>(),
				100_000,
				DEFAULT_FEE_BPS,
				DEFAULT_SLIPPAGE_BPS
			),
			store,
			admission: { admission: async () => ({ admissible: true }) },
			prices: {
				latest: async () => ({ BTCUSDT: { price: 60_000, at: clock } }),
			},
			mode: "paper",
			ownerActor: "op-02",
			emit: () => undefined,
			now: () => clock,
		});
		await risk.start();
		const handlers = createHandlers(risk, () => undefined);
		const router = Router();
		mountRoute(router, RISK_API.intent, handlers.intent);
		mountRoute(router, RISK_API.position, handlers.position);
		mountRoute(router, RISK_API.portfolio, handlers.portfolio);
		mountRoute(router, RISK_API.riskState, handlers.riskState);
		const app = express();
		app.use(express.json());
		app.use((req, _res, next) => {
			(req as unknown as { callerService?: string }).callerService =
				req.header("x-caller");
			next();
		});
		app.use(router);
		app.use(ResponseProtocol);
		await new Promise<void>((resolve) => {
			server = app.listen(0, "127.0.0.1", () => resolve());
		});
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	it("accepts the intent of the consumer, and the same decision twice makes one order", async () => {
		const client = new RiskClient({} as never);
		const first = await client.send(INTENT);
		const again = await client.send(INTENT);
		expect(first.status).not.toBe("rejected");
		expect(again.clientOrderId).toBe(first.clientOrderId);
	});

	it("reads the real position: the fill of the intent, 0 when flat, 403 for any other identity", async () => {
		const client = new RiskClient({} as never);
		expect((await client.position("BTCUSDT")).quantity).toBeCloseTo(
			INTENT.quantity
		);
		expect((await client.position("ETHUSDT")).quantity).toBe(0);
		for (const caller of ["api-gateway", "model-evaluator", "risk-execution"]) {
			expect((await read(caller, "BTCUSDT")).status).toBe(403);
		}
	});

	it("reads the portfolio through the real route: valued position, stale once the mark is old, 403 for the consumer", async () => {
		const get = (who: string) =>
			fetch(`${baseUrl}/v1/portfolio?limit=10`, {
				headers: { "x-caller": who },
			});
		const body = async () =>
			RISK_API.portfolio.responses[200].parse(
				await (await get("api-gateway")).json()
			);
		const fresh = await body();
		expect(fresh.positions).toMatchObject([
			{ symbol: "BTCUSDT", price: 60_000, stale: false },
		]);
		expect(fresh.stale).toBe(false);
		clock += 2 * LIMITS.haltAgeMs;
		expect((await body()).stale).toBe(true);
		clock -= 2 * LIMITS.haltAgeMs;
		expect((await get("decision-consumer")).status).toBe(403);
	});

	it("reads the risk state through the real route: the limits risk.limits.loaded carries, 403 for the consumer", async () => {
		const get = (who: string) =>
			fetch(`${baseUrl}/v1/risk-state`, { headers: { "x-caller": who } });
		const body = RISK_API.riskState.responses[200].parse(
			await (await get("api-gateway")).json()
		);
		expect(body).toMatchObject({
			mode: "paper",
			limits: JSON.parse(JSON.stringify(LIMITS)),
			killSwitch: { global: null, symbols: {} },
		});
		expect((await get("decision-consumer")).status).toBe(403);
	});

	it("answers a rejection as a result with its reason code", async () => {
		const result = await new RiskClient({} as never).send({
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
				decisionBar: true,
			});
		}
		const results: { status: string; reason?: string }[] = [];
		const client = new RiskClient({} as never);
		// One consumer per version, as the two pods of a rollout.
		const limits = {
			allocatedCapital: 1_000_000,
			orderLimits: { orderNotionalPct: 1, priceBandPct: 0.01, maxQuantity: {} },
			now: () => NOW,
		};
		await tickOf(client, results, "v1", limits)();
		await tickOf(client, results, "v2", limits)();
		expect(results.length).toBeGreaterThanOrEqual(2); // the mocked gap ignores v1: a free rank follows the duplicate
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
				decisionBar: true,
			});
			const client = new RiskClient({} as never);
			const results: { status: string }[] = [];
			await tickOf(client, results, "v3", {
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
			expect((await client.position("BTCUSDT")).quantity).toBeCloseTo(position);
		}
	);

	it("refuses any other identity with a 403", async () => {
		for (const caller of ["api-gateway", "model-evaluator", "risk-execution"]) {
			expect((await post(caller, INTENT)).status).toBe(403);
		}
	});
});
