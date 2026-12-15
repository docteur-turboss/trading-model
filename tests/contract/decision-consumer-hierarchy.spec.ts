import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import {
	ActivationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import {
	allocatorInputDim,
	managerInputDim,
	replaySectors,
} from "@trading-model/model-runtime/sector-replay";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { ResponseProtocol } from "@trading-model/runtime-http/response-protocol";
import express, { Router } from "express";
import { createDecisionTick } from "../../services/decision-consumer/src/application/decide";
import { RISK_API } from "../../services/risk-execution/src/adapters/inbound/api-routes";
import { createHandlers } from "../../services/risk-execution/src/adapters/inbound/handlers";
import { PaperBroker } from "../../services/risk-execution/src/adapters/outbound/paper-broker";
import { RiskExecution } from "../../services/risk-execution/src/application/risk-execution";
import { RiskLimits } from "../../services/risk-execution/src/domain/limits";
import { newState } from "../../services/risk-execution/src/domain/state";

/**
 * Intent contract of the hierarchy (ADR-0076 §8): decision-consumer decides with
 * a real allocator, manager and analyst; risk-execution's real route and service
 * accept the orders of model `allocator.default` for BTCUSDT. Only the mTLS
 * transport, the stores, the feed and the artifact store are replaced.
 */
class Memory<T> {
	value: T | null = null;
	async load() {
		return this.value;
	}
	async save(state: T) {
		this.value = JSON.parse(JSON.stringify(state)) as T;
	}
}

const MINUTE = 60_000;
const BARS = 300;
const T0 = Date.UTC(2026, 10, 26, 0, 0);
const BAR = T0 + (BARS - 1) * MINUTE;
const NOW = BAR + MINUTE + 5_000;
const CAPITAL = 100_000;
const LIMITS = RiskLimits.parse({
	allocatedCapital: CAPITAL,
	instruments: { BTCUSDT: { maxQuantity: 0.1 } },
});
const ALLOCATOR_LIMITS = { maxExposureFraction: 0.1, maxConcentration: 0.1 };
const SIMULATOR = {
	initialCash: CAPITAL,
	feeRate: 0.001,
	executionCostRate: 0.0005,
	tradeFraction: 0.1,
	observePosition: false,
};
const CANDLES = Array.from({ length: BARS }, (_, idx) => {
	const price = idx === BARS - 1 ? 60_000 : 60_000 + 300 * Math.sin(idx / 5);
	return {
		timestamp: T0 + idx * MINUTE,
		closeTimestamp: T0 + idx * MINUTE + MINUTE - 1,
		open: price - 20,
		high: price + 40,
		low: price - 40,
		close: price,
		volume: 1000 + 300 * Math.cos(idx),
	};
});

function network(inputDim: number, outputDim: number, seed: number) {
	const hidden = 3;
	return {
		weights: Float32Array.from(
			{ length: inputDim * hidden + hidden + hidden * outputDim + outputDim },
			(_, idx) => Math.sin(idx * 1.3 + seed)
		),
		genome: {
			network: {
				inputDim,
				outputDim,
				hiddenLayers: [{ neurons: hidden, activation: ActivationType.Tanh }],
				normalization: NormalisationType.None,
			},
			rl: { horizon: { frameSkip: 1 } },
		},
	};
}
const analyst = network(FEATURE_DIM, 5, 0);
const manager = network(managerInputDim(5, "mean"), 2, 9);
const allocator = network(allocatorInputDim([5]), 2, 5);

const entry = (
	symbol: string,
	version: string,
	net: ReturnType<typeof network>,
	extra: object
) => ({
	manifest: {
		symbol,
		version,
		weights: {
			sha256: createHash("sha256")
				.update(new Uint8Array(net.weights.buffer))
				.digest("hex"),
			length: net.weights.length,
		},
		genome: net.genome,
		...extra,
	},
	bytes: Buffer.from(net.weights.buffer),
});
const ENTRIES = [
	entry("allocator.default", "v1", allocator, {
		role: "allocator",
		components: [{ symbol: "sector.s", version: "s1" }],
		admission: { admissible: true },
		riskLimits: ALLOCATOR_LIMITS,
		replay: { intervalMs: MINUTE, simulator: SIMULATOR },
	}),
	entry("sector.s", "s1", manager, {
		role: "sector",
		pooling: "mean",
		components: [{ symbol: "analyst.BTCUSDT", version: "a1" }],
	}),
	entry("analyst.BTCUSDT", "a1", analyst, { role: "analyst" }),
];
const find = (symbol: string, version: string) =>
	ENTRIES.find(
		(e) => e.manifest.symbol === symbol && e.manifest.version === version
	);

describe("hierarchy intent contract: decision-consumer → risk-execution", () => {
	let server: Server;
	let baseUrl = "";

	beforeAll(async () => {
		const store = new Memory<never>();
		store.value = newState(CAPITAL, NOW) as never;
		const risk = new RiskExecution({
			limits: LIMITS,
			broker: new PaperBroker(new Memory<never>(), CAPITAL),
			store,
			admission: { admission: async () => ({ admissible: true }) },
			prices: { latest: async () => ({ BTCUSDT: { price: 60_000, at: NOW } }) },
			mode: "paper",
			ownerActor: "owner",
			emit: () => undefined,
			now: () => NOW,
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
				"spiffe://trading-model.local/ns/trading-model/sa/decision-consumer";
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

	it("fills the orders of the allocator up to its target weight", async () => {
		const call = async (method: string, path: string, body?: unknown) => {
			const res = await fetch(`${baseUrl}${path}`, {
				method,
				headers: { "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			return res.json();
		};
		const results: { status: string; reason?: string }[] = [];
		const tick = createDecisionTick({
			promoted: [{ symbol: "allocator.default", version: "v1" }],
			trainer: {
				manifest: async (symbol, version) =>
					find(symbol, version)?.manifest as never,
				weights: async (symbol, version) => ({
					bytes: find(symbol, version)?.bytes as Buffer,
				}),
			},
			scraper: {
				marketRecords: async () => ({ books: [], trades: [] }),
				candles: async (_s, from, to) =>
					CANDLES.filter(
						(c) => c.timestamp >= from && c.timestamp < to
					) as never,
			},
			risk: {
				position: (symbol) => call("GET", `/positions/${symbol}`),
				send: async (intent) => {
					const result = await call("POST", "/intents", intent);
					results.push(result);
					return result;
				},
			},
			audit: { promotionLoaded: async () => undefined },
			windowBars: BARS,
			allocatedCapital: CAPITAL,
			orderLimits: {
				orderNotionalPct: LIMITS.orderNotionalPct,
				priceBandPct: LIMITS.priceBandPct,
				maxQuantity: { BTCUSDT: LIMITS.instruments.BTCUSDT.maxQuantity },
			},
			highWater: {
				read: async () => ({ peak: 1, equity: 1, bar: 0 }),
				update: async () => 1,
			},
			now: () => NOW,
		});
		await tick();
		let share = 0;
		replaySectors({
			sectors: [
				{
					manager,
					pooling: "mean",
					assets: [
						{ symbol: "analyst.BTCUSDT", analyst, candles: CANDLES as never },
					],
				},
			],
			allocator: { network: allocator, limits: ALLOCATOR_LIMITS },
			testFrom: 0,
			simulator: { ...SIMULATOR, maxExposureFraction: 0.1 },
			onBar: ({ targets }) => {
				share = targets[0].share;
			},
		});
		expect(share).toBeGreaterThan(0);
		expect(results.length).toBeGreaterThan(0);
		expect(results.map((r) => r.status)).not.toContain("rejected");
		const { quantity } = await call("GET", "/positions/BTCUSDT");
		// A buy never passes the exposure cap valued at the worst price risk-execution can check.
		const target = (share * CAPITAL) / 60_000;
		expect(quantity).toBeLessThanOrEqual(target);
		expect(quantity).toBeGreaterThan(0.98 * target);
	});
});
