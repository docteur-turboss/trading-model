import { execFileSync } from "node:child_process";
import { describe, expect, it, jest } from "@jest/globals";
import {
	eventually,
	externalRequest,
	GATEWAY_API_KEY,
	persistedCandles,
	untilHealthy,
} from "./helpers";

/**
 * Restarts core services and checks the mesh heals by itself. Runs with the
 * rest of the E2E suites serially (maxWorkers: 1): the restarts would break
 * concurrent suites.
 */

const RECOVERY_TIMEOUT_MS = 90_000;

jest.setTimeout(RECOVERY_TIMEOUT_MS + 60_000);

const WAIT = { timeoutMs: RECOVERY_TIMEOUT_MS, intervalMs: 3000 };

/** Runs `check` with the bus down, then waits for Redis to be back. */
async function withRedisDown(check: () => Promise<void>): Promise<void> {
	execFileSync("docker", ["stop", "trading-redis"], { stdio: "ignore" });
	try {
		await check();
	} finally {
		execFileSync("docker", ["start", "trading-redis"], { stdio: "ignore" });
		await untilHealthy("trading-redis", WAIT);
	}
}

describe("Resilience E2E", () => {
	// The gateway resolves the Service DNS name, never the registry (ADR-0072).
	it("routes to a healthy service while Redis is down", async () => {
		await withRedisDown(async () => {
			// Query unseen by the other suites: not served from the gateway cache.
			const { status } = await externalRequest(
				"/v2/financial-scraper/candles/symbols/BTCUSDT?limit=7",
				{ headers: { "x-api-key": GATEWAY_API_KEY } }
			);
			expect(status).toBe(200);
		});
	});

	// The scraper persists before publishing (publish cursor): neither a bus
	// outage nor a scraper restart during it may stop the persistence. The stub
	// closes one candle a minute.
	it(
		"keeps persisting candles during a bus outage (Redis down), across a scraper restart",
		async () => {
			const before = persistedCandles("BTCUSDT");

			await withRedisDown(async () => {
				await eventually(
					"a candle persisted while the bus is down",
					() => (persistedCandles("BTCUSDT") > before ? true : undefined),
					WAIT
				);
				execFileSync("docker", ["restart", "trading-scraper"], {
					stdio: "ignore",
				});
				await untilHealthy("trading-scraper", WAIT);
				const afterRestart = persistedCandles("BTCUSDT");
				await eventually(
					"a candle persisted after the scraper restart",
					() => (persistedCandles("BTCUSDT") > afterRestart ? true : undefined),
					WAIT
				);
			});
		},
		6 * RECOVERY_TIMEOUT_MS
	);
});
