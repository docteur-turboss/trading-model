import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ResponseProtocol } from "@trading-model/runtime-http/response-protocol";
import express from "express";
import { ScraperSignalHistory } from "../../packages/model-runtime/src/signals/scraper-signal-history";
import { FINANCIAL_ROUTES } from "../../services/financial-scraper/src/adapters/inbound/http/routes";
import { SIGNAL_REGISTRY } from "../../services/financial-scraper/src/config/signal-registry";
import { ScraperSectors } from "../../services/risk-execution/src/adapters/outbound/scraper-sectors";

/**
 * Signal contract: trader-trainer's `ScraperSignalHistory` → financial-scraper's
 * `GET /v2/signals/assets/:assetId`. The real adapter reads over HTTP from the
 * real route; only the MySQL store and the mTLS client are replaced (the
 * client keeps its schema check).
 */

let baseUrl = "";
const findForAsset = jest.fn<Promise<any>, [any]>();
jest.mock(
	"../../services/financial-scraper/src/adapters/outbound/persistence/signal-store",
	() => ({ createMySqlSignalStore: () => ({ findForAsset }) })
);
jest.mock("@trading-model/runtime-http/http-client", () => ({
	serviceUrl: (name: string, path: string) => `https://${name}:3000${path}`,
	HttpClient: {
		createWithTls: () => ({
			get: async (url: string, _options: unknown, schema: any) => {
				const res = await fetch(url.replace(/^https:\/\/[^/]+/, baseUrl));
				if (!res.ok) {
					throw new Error(`${res.status}`);
				}
				return schema.parse(await res.json());
			},
		}),
	},
}));

const SIGNAL = (n: number) => ({
	id: n.toString(16).padStart(64, "0"),
	schemaVersion: 1,
	sourceId: "binance",
	assetId: "BTC",
	sector: null,
	area: null,
	observedAt: new Date(
		Date.parse("2026-01-01T00:00:00.000Z") + n * 1000
	).toISOString(),
	ingestedAt: "2026-01-01T00:00:00.000Z",
	confidenceScore: 1,
	dimension: "market",
	payload: { metric: "close", value: n, unit: "USD" },
});

describe("signal contract: trader-trainer → financial-scraper", () => {
	let server: Server;

	beforeAll(async () => {
		const app = express();
		app.use(FINANCIAL_ROUTES({} as never, SIGNAL_REGISTRY));
		app.use(ResponseProtocol);
		await new Promise<void>((resolve) => {
			server = app.listen(0, "127.0.0.1", () => resolve());
		});
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	const history = new ScraperSignalHistory({} as never);

	it("reads a window the route cuts, once each, and rejects an unknown asset", async () => {
		const all = Array.from({ length: 5002 }, (_, n) => SIGNAL(n));
		findForAsset.mockImplementation(
			async ({ from, to, limit }: any) =>
				all
					.filter(
						(s) =>
							Date.parse(s.observedAt) >= from && Date.parse(s.observedAt) < to
					)
					.slice(0, limit) as never
		);

		const signals = await history.loadWindow(
			"BTC",
			Date.parse("2026-01-01T00:00:00.000Z"),
			Date.parse("2026-01-02T00:00:00.000Z")
		);

		expect(signals.map((s) => s.id)).toEqual(all.map((s) => s.id));
		await expect(history.loadWindow("NOPE", 0, 1)).rejects.toThrow("404");
	});

	it("gives risk-execution the sector of each Binance symbol of the registry (ADR-0076)", async () => {
		const sectors = new ScraperSectors(() => history.assets(), {
			load: async () => null,
			save: async () => undefined,
		});
		await sectors.refresh();
		expect(sectors.current()).toMatchObject({
			status: "fresh",
			sectors: { BTCUSDT: "crypto", ETHUSDT: "crypto" },
		});
	});
});
