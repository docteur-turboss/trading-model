import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import {
	type ApiRoute,
	responseIssues,
} from "@trading-model/runtime-http/api-route/api-route";
import express from "express";

jest.mock("../../../../../src/infrastructure/config/env", () => ({
	ENV: { INSTANCE_ID: "trader-trainer-1" },
}));

import { FEATURE_LAYOUT } from "@trading-model/model-runtime/feature-vector-codec";
import { TRAINER_API } from "../../../../../src/adapters/inbound/http/api-routes";
import { TRAINER_ROUTES } from "../../../../../src/adapters/inbound/http/routes";
import { FileModelArtifactStore } from "../../../../../src/adapters/outbound/file-model-artifact-store";
import { createDefaultGenome } from "../../../../../src/domain/genetic-algorithm/factory";
import { AGENT, listen } from "../../../../support/app-fixtures";

/** A trainer that trained BTCUSDT and nothing else. */
const trainer = {
	isTraining: () => false,
	getCurrentSymbol: () => "BTCUSDT",
	getGeneration: () => 3,
	getBestAgentSummary: () => AGENT,
	getAllSnapshots: () => new Map(),
	getSnapshotForSymbol: (symbol: string) =>
		symbol === "BTCUSDT"
			? { generation: 3, buildBestAgentSummary: () => AGENT }
			: undefined,
} as never;

describe("trader-trainer model routes (ADR-0022)", () => {
	let root: string;
	let server: Awaited<ReturnType<typeof listen>>;
	let version: string;
	let sha256: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "models-api-"));
		const models = new FileModelArtifactStore({ root, retention: 5 });
		const saved = await models.save({
			symbol: "BTCUSDT",
			instanceId: "trader-trainer-1",
			bestGenome: createDefaultGenome("g-1"),
			weights: new Float32Array([0.5, -0.25, 1]),
			features: FEATURE_LAYOUT,
			normalization: { candle: { close: { count: 3, mean: 1, m2: 0 } } },
			summary: AGENT as never,
		});
		({ version, sha256 } = saved);

		const app = express();
		app.use(TRAINER_ROUTES(trainer, { models }));
		server = await listen(app);
	});

	afterAll(async () => {
		await server.close();
		await rm(root, { recursive: true, force: true });
	});

	/** GET the path, check the JSON response against the route's entry. */
	async function get(route: ApiRoute, path: string) {
		const res = await fetch(
			`${server.baseUrl}${route.path.startsWith("/v1") ? "/v1" : ""}${path}`
		);
		const body = (await res.json()) as any;
		expect(responseIssues(route, res.status, body)).toEqual([]);
		return { status: res.status, body };
	}

	it("GET /training-agents/:symbol answers the latest model, not the population", async () => {
		const { status, body } = await get(
			TRAINER_API.trainingAgent,
			"/training-agents/BTCUSDT"
		);

		expect(status).toBe(200);
		expect(body.data.model).toMatchObject({ version, sha256 });
		expect(body.data).not.toHaveProperty("generationContext");
	});

	it("GET /models/:symbol lists the stored versions", async () => {
		const { status, body } = await get(
			TRAINER_API.listModels,
			"/models/BTCUSDT"
		);

		expect(status).toBe(200);
		expect(body.data).toEqual([
			expect.objectContaining({
				version,
				sha256,
				metrics: expect.objectContaining({ fitness: 1.2 }),
			}),
		]);
		expect((await get(TRAINER_API.listModels, "/models/ETHUSDT")).body).toEqual(
			{ data: [] }
		);
	});

	it("GET /models/:symbol/:version answers the manifest, without weights", async () => {
		const { status, body } = await get(
			TRAINER_API.getModel,
			`/models/BTCUSDT/${version}`
		);

		expect(status).toBe(200);
		expect(body.data).toMatchObject({
			version,
			weights: { length: 3, sha256 },
			features: { dim: 18 },
		});
		expect(JSON.stringify(body)).not.toContain("trainedWeights");
	});

	it.each([
		[
			"an unknown version",
			"/models/BTCUSDT/20201010T101010Z-0123456789ab",
			404,
		],
		["a malformed version", "/models/BTCUSDT/latest", 400],
		["a path traversal", "/models/..%2F..%2Fetc/x", 400],
	])(
		"GET /models/:symbol/:version rejects %s",
		async (_label, path, expected) => {
			expect((await get(TRAINER_API.getModel, path)).status).toBe(expected);
		}
	);
});
