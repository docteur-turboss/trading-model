import { describe, expect, it, jest } from "@jest/globals";
import {
	apiRequest,
	countRows,
	docker,
	eventually,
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

const killSwitch = (action: "kill-switch" | "kill-switch/rearm") =>
	apiRequest(`/v1/risk-execution/admin/${action}`, {
		method: "POST",
		body: { scope: "global", reason: "e2e" },
	});

describe("Resilience E2E", () => {
	// The stub closes one candle a minute.
	it("keeps persisting candles across a scraper restart", async () => {
		docker("restart", "trading-scraper");
		await untilHealthy("trading-scraper", WAIT);
		const afterRestart = persistedCandles("BTCUSDT");
		await eventually(
			"a candle persisted after the scraper restart",
			() => (persistedCandles("BTCUSDT") > afterRestart ? true : undefined),
			WAIT
		);
	});

	// MySQL is not used here: its outage needs the fix of #4719.
	it(
		"delivers an event emitted during a Redis outage to audit_events (risk-execution outbox)",
		async () => {
			const engaged = "topic='risk.kill-switch.engaged'";
			await killSwitch("kill-switch/rearm");
			const before = countRows("audit_events", engaged);
			docker("stop", "trading-redis");
			try {
				expect((await killSwitch("kill-switch")).status).toBe(200);
			} finally {
				docker("start", "trading-redis");
				await untilHealthy("trading-redis", WAIT);
			}
			try {
				await eventually(
					"the kill switch event in audit_events after Redis is back",
					() =>
						countRows("audit_events", engaged) > before ? true : undefined,
					WAIT
				);
			} finally {
				await killSwitch("kill-switch/rearm");
			}
		},
		3 * RECOVERY_TIMEOUT_MS
	);
});
