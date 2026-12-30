import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import {
	type ApiRoute,
	responseIssues,
} from "@trading-model/runtime-http/api-route/api-route";
import express from "express";

import { TRAINER_API } from "../../src/adapters/inbound/http/api-routes";
import { TRAINER_ROUTES } from "../../src/adapters/inbound/http/routes";
import type { Trainer, TrainerDeps } from "../../src/application/trainer";
import { MarketDataBuffer } from "../../src/domain/market-data-buffer";
import { feedCandles } from "../fixtures/market-data.fixture";
import { makeTrainer } from "../fixtures/trainer-deps.fixture";
import { AGENT, listen } from "../support/app-fixtures";

/** A genome with its trained weights, as the population holds it. */
const GENOME = {
	network: { layers: 2 },
	trainedWeights: new Float32Array([0.5, -0.25]),
};

function snapshot(generationContext: unknown) {
	return {
		symbol: "BTCUSDT",
		generation: 3,
		generationContext,
		buildBestAgentSummary: () => AGENT,
	} as never;
}

describe("Server routes", () => {
	let trainer: Trainer;
	let server: Awaited<ReturnType<typeof listen>>;
	let buffer: MarketDataBuffer;
	let onRun: TrainerDeps["runner"];

	beforeEach(async () => {
		buffer = new MarketDataBuffer({ maxSize: 500 });
		trainer = makeTrainer(buffer, { runner: (...args) => onRun(...args) });
		const models = {
			latest: async () => undefined,
			list: async () => [],
			count: async () => 0,
			manifest: async () => undefined,
			allocation: async () => undefined,
			save: async () => {
				throw new Error("not used");
			},
		};
		const app = express();
		app.use(TRAINER_ROUTES(trainer, { models }));
		server = await listen(app);
	});

	afterEach(async () => {
		jest.restoreAllMocks();
		await server.close();
	});

	async function get(route: ApiRoute, path: string) {
		const res = await fetch(`${server.baseUrl}/v1${path}`);
		const result = { status: res.status, body: (await res.json()) as unknown };
		expect(responseIssues(route, result.status, result.body)).toEqual([]);
		return result;
	}

	it("GET /training-status should return idle status when no training is active", async () => {
		const result = await get(TRAINER_API.trainingStatus, "/training-status");

		expect(result.status).toBe(200);
		expect(result.body).toEqual({
			data: {
				training: false,
				symbol: "",
				generation: 0,
				stage: null,
				sector: null,
				bestScore: null,
				startedAt: null,
				endedAt: null,
			},
		});
	});

	it("GET /training-status should name the stage of the training in flight, then keep how the last one ended", async () => {
		feedCandles(buffer, "BTCUSDT", 130);
		let during: unknown;
		onRun = async (_windowSets, _settings, telemetry) => {
			telemetry?.bestFitnessUpdated?.(1.5);
			during = (await get(TRAINER_API.trainingStatus, "/training-status")).body;
			throw new Error("runner failed");
		};

		await trainer.train("BTCUSDT" as never);

		expect(during).toMatchObject({
			data: { training: true, stage: "asset", bestScore: 1.5, endedAt: null },
		});
		const done = await get(TRAINER_API.trainingStatus, "/training-status");
		expect(done.body).toMatchObject({
			data: { training: false, stage: null, bestScore: 1.5 },
		});
		expect((done.body as { data: { endedAt: unknown } }).data.endedAt).toEqual(
			expect.any(String)
		);
	});

	it("GET /best-agent should return 404 when no agent has been trained", async () => {
		const result = await get(TRAINER_API.bestAgent, "/best-agent");

		expect(result.status).toBe(404);
		expect(result.body).toEqual({
			error: "No trained agent available at the moment.",
		});
	});

	it("GET /best-agent should return the best agent once trained", async () => {
		jest.spyOn(trainer, "getBestAgentSummary").mockReturnValue(AGENT as never);

		const result = await get(TRAINER_API.bestAgent, "/best-agent");

		expect(result.status).toBe(200);
		expect(result.body).toMatchObject({
			data: { agent: AGENT, training: false },
		});
	});

	it("GET /training-agents should list the trained symbols", async () => {
		jest
			.spyOn(trainer, "getAllSnapshots")
			.mockReturnValue(new Map([["BTCUSDT", snapshot(null)]]) as never);

		const result = await get(TRAINER_API.trainingAgents, "/training-agents");

		expect(result.status).toBe(200);
		expect(result.body).toMatchObject({
			data: { agents: [{ symbol: "BTCUSDT", agent: AGENT, generation: 3 }] },
		});
	});

	it("GET /training-agents/:symbol should send the agent, without the population", async () => {
		jest
			.spyOn(trainer, "getSnapshotForSymbol")
			.mockReturnValue(
				snapshot({ generation: 3, population: [GENOME], archive: [] })
			);

		const result = await get(
			TRAINER_API.trainingAgent,
			"/training-agents/BTCUSDT"
		);

		expect(result.status).toBe(200);
		expect(result.body).toMatchObject({
			data: { symbol: "BTCUSDT", agent: AGENT, model: null },
		});
		// Weights and populations never leave through this route (ADR-0022).
		expect(JSON.stringify(result.body)).not.toContain("trainedWeights");
	});

	it("GET /training-agents/:symbol should return 404 for an untrained symbol", async () => {
		const result = await get(
			TRAINER_API.trainingAgent,
			"/training-agents/ETHUSDT"
		);

		expect(result.status).toBe(404);
		expect(result.body).toEqual({
			error: "No trained agent for symbol ETHUSDT.",
		});
	});
});
