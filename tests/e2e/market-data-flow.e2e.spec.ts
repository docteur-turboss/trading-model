import { describe, it, jest } from "@jest/globals";
import { CALLER, eventually, meshRequest, persistedCandles } from "./helpers";

/**
 * Market data flow: Binance (stub) → financial-scraper cron → MySQL, and
 * financial-scraper API → trader-trainer buffer.
 *
 * Health checks stay green while this path is broken (2026-10: the scrape
 * cron never started and nothing was published), so this spec asserts the
 * data itself. Needs the E2E overlay (tests/e2e/docker-compose.e2e.yml).
 */

const POLL = { timeoutMs: 120_000, intervalMs: 5_000 };
const SYMBOL = "BTCUSDT";

jest.setTimeout(POLL.timeoutMs + 30_000);

/** Size of the trainer buffer of SYMBOL, read with the gateway SVID; 0 if absent. */
function trainerBufferSize(): number {
	const match = meshRequest(
		CALLER.gateway,
		"https://trader-trainer:3000/metrics"
	).body.match(
		new RegExp(
			`^tt_market_data_buffer_size\\{symbol="${SYMBOL}"\\} (\\S+)$`,
			"m"
		)
	);
	return match ? Number(match[1]) : 0;
}

describe("Market data flow E2E", () => {
	it.each([
		[
			"persists the candles the scraper fetches from Binance",
			"MySQL",
			() => persistedCandles(SYMBOL),
		],
		[
			"delivers the published market data to the trainer",
			"the trainer buffer",
			trainerBufferSize,
		],
	])("%s", async (_name, where, count) => {
		await eventually(
			`${SYMBOL} candles in ${where}`,
			() => (count() > 0 ? true : undefined),
			POLL
		);
	});
});
