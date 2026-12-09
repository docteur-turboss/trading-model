import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it, jest } from "@jest/globals";
import {
	apiRequest,
	CALLER,
	e2eTestTimeout,
	eventually,
	meshRequest,
} from "./helpers";

/**
 * Training to evaluation: Binance stub → scraper → trainer buffer → short GA run
 * → stored model + `training.model.published` → read through the gateway →
 * evaluated by model-evaluator from the artifact volume (ADR-0089). Needs the E2E
 * overlay, which shrinks the training (tests/e2e/docker-compose.e2e.yml).
 */

const TRAINING_TIMEOUT_MS = 240_000;
const POLL = { timeoutMs: TRAINING_TIMEOUT_MS, intervalMs: 5_000 };
const SYMBOL = "BTCUSDT";
const AUDIT = "https://audit-logger:3000";

jest.setTimeout(TRAINING_TIMEOUT_MS + e2eTestTimeout * 2);

interface ModelSummary {
	version: string;
	createdAt: string;
	sha256: string;
	metrics: Record<string, unknown>;
}

const PUBLISHED = "training.model.published";

let latest: ModelSummary;
let version = "";

describe("Model training flow E2E", () => {
	beforeAll(async () => {
		[latest] = await eventually(
			`a ${SYMBOL} model via the gateway`,
			async () => {
				const { status, body } = await apiRequest(
					`/v1/trader-trainer/models/${SYMBOL}`
				);
				const data =
					status === 200
						? (JSON.parse(body) as { data: ModelSummary[] }).data
						: [];
				return data.length > 0 ? data : undefined;
			},
			POLL
		);
		version = latest.version;
	});

	it("serves a published model manifest through the gateway", async () => {
		expect(version).not.toBe("");
		expect(latest.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(Number.isNaN(Date.parse(latest.createdAt))).toBe(false);
		expect(Object.keys(latest.metrics).length).toBeGreaterThan(0);

		const manifest = await apiRequest(
			`/v1/trader-trainer/models/${SYMBOL}/${version}`
		);
		expect(manifest.status).toBe(200);
		expect(
			(JSON.parse(manifest.body) as { data: { symbol: string } }).data.symbol
		).toBe(SYMBOL);
	});

	it(`records ${PUBLISHED} in the audit trail`, async () => {
		const found = await eventually(
			`${PUBLISHED} in audit-logger`,
			() => {
				const { status, body } = meshRequest(
					CALLER.gateway,
					`${AUDIT}/v1/events?topic=${PUBLISHED}&limit=100`
				);
				if (status !== 200) {
					return;
				}
				const matches = (
					JSON.parse(body) as { docs: Array<{ payload: { symbol?: string } }> }
				).docs.filter((doc) => doc.payload?.symbol === SYMBOL);
				return matches.length > 0 ? matches : undefined;
			},
			POLL
		);
		expect(found.length).toBeGreaterThan(0);
	});

	it("has model-evaluator record the published model", async () => {
		const record = await eventually(
			"the evaluation record",
			() =>
				execFileSync(
					"docker",
					[
						"exec",
						"trading-model-evaluator",
						"cat",
						`/data/evaluations/${SYMBOL}/${version}.json`,
					],
					{ encoding: "utf8" }
				),
			POLL
		);
		expect(JSON.parse(record)).toMatchObject({ symbol: SYMBOL, version });
	});
});
