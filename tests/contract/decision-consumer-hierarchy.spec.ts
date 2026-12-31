import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import BusClient from "@trading-model/messaging-client";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import {
	ActivationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import {
	allocatorInputDim,
	analystView,
	managerInputDim,
	replaySectors,
} from "@trading-model/model-runtime/sector-replay";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { ResponseProtocol } from "@trading-model/runtime-http/response-protocol";
import express, { Router } from "express";
import {
	DECISION_EVENT_VALIDATORS,
	DecisionEvent,
} from "../../packages/contracts/src/decision-events";
import { RedisMessageJournal } from "../../packages/messaging-client/src/bus/redis-journal";
import { StreamRedis } from "../../packages/messaging-client/tests/fixtures/stream-redis";
import { createMessageHandler } from "../../services/audit-logger/src/adapters/inbound/subscription/audit-subscriber";
import { DECISION_ROUTES } from "../../services/decision-consumer/src/adapters/inbound/http/routes";
import { PromotionAudit } from "../../services/decision-consumer/src/adapters/outbound/promotion-audit";
import { createDecisionTick } from "../../services/decision-consumer/src/application/decide";
import { EngineState } from "../../services/decision-consumer/src/domain/engine-state";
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
import { ModelArtifactService } from "../../services/trader-trainer/src/application/model-artifact-service";
import { createDefaultGenome } from "../../services/trader-trainer/src/domain/genetic-algorithm/factory";

/**
 * Intent contract of the hierarchy (ADR-0076 §8): decision-consumer decides with
 * a real allocator, manager and analyst; risk-execution's real route and service
 * accept the orders of model `allocator.default` for BTCUSDT; its decision reaches
 * audit-logger's handler over the bus library. Only the mTLS transport, Redis,
 * MySQL, the feed and the artifact store are replaced.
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
/** Verdict the real trainer service writes for an allocator whose test curve beats its benchmark. */
async function storedAdmission(gain: number) {
	let saved: { admission?: unknown } = {};
	const dataBuffer = {
		snapshotNormalization: () => ({}),
		signalKeys: [],
		marketGroups: [],
	};
	const models = {
		latest: async () => null,
		list: async () => [],
		count: async () => 0,
		save: async (manifest: typeof saved) => {
			saved = manifest;
			return {
				version: "v1",
				sha256: "x",
				createdAt: new Date().toISOString(),
			};
		},
	};
	const genome = createDefaultGenome("allocator");
	const bars = Array.from({ length: 400 }, (_, idx) => idx);
	await new ModelArtifactService(
		dataBuffer as never,
		{
			models,
			instanceId: "trader-trainer-1",
		} as never
	).store(
		{
			success: true,
			symbol: "BTCUSDT",
			bestGenome: { ...genome, trainedWeights: new Float32Array([1]) },
			bestFitness: 1,
			bestFitnessMeta: {
				evaluatedOn: "test",
				trades: 5,
				barsPerYear: 365,
				pnlCurve: new EpisodeScores(
					bars.map((idx) => gain + 0.1 * Math.sin(idx))
				),
				benchmark: bars.map((idx) => ({
					timestamp: idx * 86_400_000,
					price: 0.01 * Math.sin(idx),
				})),
			},
			generation: 1,
		} as never,
		[],
		{} as never,
		undefined,
		{ role: "allocator", symbol: "allocator.default" }
	);
	return saved.admission;
}

let ENTRIES: ReturnType<typeof entry>[];
const buildEntries = (admission: unknown) => [
	entry("allocator.default", "v1", allocator, {
		role: "allocator",
		components: [{ symbol: "sector.s", version: "s1" }],
		admission,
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
		ENTRIES = buildEntries(await storedAdmission(0.5));
		const store = new Memory<never>();
		store.value = newState(CAPITAL, NOW) as never;
		const risk = new RiskExecution({
			limits: LIMITS,
			broker: new PaperBroker(
				new Memory<never>(),
				CAPITAL,
				DEFAULT_FEE_BPS,
				DEFAULT_SLIPPAGE_BPS
			),
			store,
			admission: { admission: async () => ({ admissible: true }) },
			prices: { latest: async () => ({ BTCUSDT: { price: 60_000, at: NOW } }) },
			mode: "paper",
			ownerActor: "op-02",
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
			(req as unknown as { callerService: string }).callerService =
				"decision-consumer";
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

	it("the trainer refuses an allocator that fails ADR-0069", async () => {
		expect(await storedAdmission(-0.5)).toMatchObject({ admissible: false });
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
		const redis = new StreamRedis();
		const bus = (serviceName: string) =>
			new BusClient({
				journal: new RedisMessageJournal({ redis, keyPrefix: "p" }),
				instanceId: `${serviceName}-1`,
				serviceName,
			} as never);
		const chained: { metadata: { topic: string }; payload: any }[] = [];
		const auditLogger = bus("audit-logger");
		await auditLogger.subscribe(
			Object.values(DecisionEvent),
			createMessageHandler(
				{ insert: async (event: never) => void chained.push(event) } as never,
				1
			)
		);
		const engine = new EngineState(true);
		const deps = {
			promoted: [{ symbol: "allocator.default", version: "v1" }],
			trainer: {
				manifest: async (symbol, version) =>
					find(symbol, version)?.manifest as never,
				weights: async (symbol, version) => ({
					bytes: find(symbol, version)?.bytes as Buffer,
				}),
			},
			signals: { loadWindow: async () => [] },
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
			audit: new PromotionAudit(bus("decision-consumer")),
			engine,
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
		} satisfies Parameters<typeof createDecisionTick>[0];
		await createDecisionTick(deps)();
		// A restart decides the same bar again: audit-logger chains it once.
		await createDecisionTick(deps)();
		const decided = () =>
			chained.filter(
				(e) => e.metadata.topic === DecisionEvent.AllocationDecided
			);
		for (let i = 0; i < 100 && decided().length === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		await auditLogger.stop();
		let share = 0;
		let signal: number[] = [];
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
			onBar: ({ targets, signals }) => {
				share = targets[0].share;
				signal = signals[0];
			},
		});
		expect(decided()).toEqual([
			expect.objectContaining({
				payload: {
					symbol: "allocator.default",
					version: "v1",
					bar: BAR,
					sectors: [
						{
							symbol: "sector.s",
							before: expect.any(Number),
							after: expect.any(Number),
						},
					],
					assets: [{ symbol: "BTCUSDT", share }],
					cash: 1 - share,
					analysts: [
						{
							sector: "sector.s",
							symbol: "BTCUSDT",
							output: "distribution",
							...analystView(signal),
							bar: BAR,
						},
					],
				},
			}),
		]);
		// `GET /engine` answers that same decision, with the time it was made (route scope `read`).
		const app = express().use(DECISION_ROUTES(engine)).use(ResponseProtocol);
		const engineServer = await new Promise<Server>((resolve) => {
			const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
		});
		const port = (engineServer.address() as AddressInfo).port;
		const read = async (query: string) =>
			(await fetch(`http://127.0.0.1:${port}/v1/engine${query}`)).json();
		const { data: full } = await read("");
		const { payload } = decided()[0];
		expect(full).toEqual({
			decided: true,
			model: { symbol: payload.symbol, version: payload.version },
			bar: payload.bar,
			decidedAt: NOW,
			sectors: payload.sectors,
			// The restart's decision is the last one: its order was already filled.
			assets: [{ ...payload.assets[0], reason: "no-room" }],
			cash: payload.cash,
			analysts: payload.analysts.map((one: object) => ({ ...one, judged: 0 })),
		});
		const { data: sectorsOnly } = await read("?level=sectors");
		expect(sectorsOnly.analysts).toBeUndefined();
		expect(sectorsOnly.sectors).toEqual(payload.sectors);
		expect((await read("?sector=sector.s")).data.analysts).toHaveLength(1);
		expect(await read("?sector=nope")).toEqual({ error: "Unknown sector" });
		await new Promise((resolve) => engineServer.close(resolve));
		expect(share).toBeGreaterThan(0);
		expect(results.length).toBeGreaterThan(0);
		expect(results.map((r) => r.status)).not.toContain("rejected");
		const { quantity } = await call("GET", "/positions/BTCUSDT");
		// A buy never passes the exposure cap valued at the worst price risk-execution can check.
		const target = (share * CAPITAL) / 60_000;
		expect(quantity).toBeLessThanOrEqual(target);
		expect(quantity).toBeGreaterThan(0.98 * target);
	});

	it("keeps a decision of 2 400 assets under 1 MiB (#5210)", () => {
		const symbols = Array.from({ length: 2400 }, (_, idx) => `ASSET${idx}USDT`);
		const decision = DECISION_EVENT_VALIDATORS[
			DecisionEvent.AllocationDecided
		].parse({
			symbol: "allocator.default",
			version: "v1",
			bar: BAR,
			sectors: [{ symbol: "sector.s", before: 1 / 3, after: 1 / 7 }],
			assets: symbols.map((symbol) => ({
				symbol,
				share: 1 / 2401,
				reason: "below-min-gap",
			})),
			cash: 1 / 2401,
			analysts: symbols.map((symbol) => ({
				sector: "sector.crypto.layer-1",
				symbol,
				output: "vector",
				view: -0.5,
				confidence: 1 / 3,
				horizon: 24,
				bar: BAR,
			})),
		});
		// Measured 2026-12-30: 569 189 bytes, linear in the assets (about 240 per asset).
		expect(Buffer.byteLength(JSON.stringify(decision))).toBeLessThan(2 ** 20);
	});
});
