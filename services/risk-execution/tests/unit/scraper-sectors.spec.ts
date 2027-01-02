import { expect, it } from "@jest/globals";
import {
	ScraperSectors,
	type SectorCopy,
} from "../../src/adapters/outbound/scraper-sectors";
import { MemoryStore, T0 } from "../risk-fixture";

const BTC = { sector: "crypto", aliases: { binance: "BTCUSDT" } };
const AAPL = { sector: "technology", aliases: { twelvedata: "AAPL" } };
const down = async () => {
	throw new Error("ECONNREFUSED");
};
const up = async () => [BTC, AAPL] as never;

it("builds the table from the `binance` aliases, then serves its copy while the scraper is down, through a restart", async () => {
	const store = new MemoryStore<SectorCopy>();
	let read: () => Promise<never> = up;
	const sectors = new ScraperSectors(
		() => read(),
		store,
		() => T0
	);
	await sectors.refresh();
	const fresh = { at: T0, sectors: { BTCUSDT: "crypto" } };
	expect(sectors.current()).toEqual({ status: "fresh", ...fresh });
	expect(store.value).toEqual(fresh);
	read = down;
	await sectors.refresh();
	expect(sectors.current()).toEqual({ status: "copy", ...fresh });
	const restarted = new ScraperSectors(down, store);
	await restarted.refresh();
	expect(restarted.current()).toEqual({ status: "copy", ...fresh });
});

it.each([
	["no copy", new MemoryStore<SectorCopy>()],
	[
		"an unreadable copy",
		Object.assign(new MemoryStore<SectorCopy>(), { unreadable: true }),
	],
	[
		"a copy of another shape",
		Object.assign(new MemoryStore<SectorCopy>(), { value: { sectors: [] } }),
	],
])("scraper down with %s: every sector unknown", async (_n, store) => {
	const sectors = new ScraperSectors(down, store as never);
	await sectors.refresh();
	expect(sectors.current()).toEqual({
		status: "unknown",
		at: null,
		sectors: {},
	});
});
