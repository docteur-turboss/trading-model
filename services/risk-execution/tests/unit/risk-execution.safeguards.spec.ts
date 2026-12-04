import { describe, expect, it } from "@jest/globals";
import { assertExecutionLock } from "../../src/domain/execution-mode";
import { build, intent, world } from "../risk-fixture";

describe("reconciliation (ADR-0064 §4)", () => {
	it("is not ready before the first pass and engages the switch on an extra broker position", async () => {
		const ctx = build();
		expect(ctx.svc.isReady()).toBe(false);
		await ctx.svc.start();
		expect(ctx.svc.isReady()).toBe(true);
		// Someone changes the paper ledger behind the service.
		await ctx.broker.submit({
			clientOrderId: "ghost",
			symbol: "ETHUSDT",
			side: "buy",
			quantity: 1,
			referencePrice: 3_000,
		});
		world.clock += 301_000;
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.global).toBe("reconciliation");
		expect(ctx.svc.isReady()).toBe(false);
		expect(ctx.svc.status().mismatch).toBe(true);
		expect(
			ctx.events.some((e) => e.startsWith("reconciliation.mismatch"))
		).toBe(true);
	});
});

describe("stale data (ADR-0064 §7)", () => {
	it("halts a symbol after 15 min, and every symbol stale engages the global switch", async () => {
		const ctx = build();
		world.market = {}; // never read: not stale
		await ctx.svc.start();
		world.clock += 16 * 60_000;
		await ctx.svc.tick();
		expect(ctx.svc.status()).toMatchObject({
			killSwitch: { global: null, symbols: {} },
			oldestPriceAgeSeconds: 0,
		});
		world.market = { BTCUSDT: 60_000, ETHUSDT: 3_000 };
		await ctx.svc.tick();
		delete world.market.BTCUSDT; // the BTCUSDT feed stops, ETHUSDT keeps coming
		world.clock += 16 * 60_000;
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.symbols.BTCUSDT).toBe("stale_data");
		expect(ctx.svc.status().killSwitch.global).toBeNull();
		world.marketAt = world.clock; // every feed frozen
		world.clock += 16 * 60_000;
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.global).toBe("stale_data");
	});

	it("a frozen price read engages the halt even when every intent carries a fresh referenceAt", async () => {
		const ctx = build();
		await ctx.svc.start();
		world.marketAt = world.clock;
		for (let n = 0; n < 4; n++) {
			world.clock += 5 * 60_000;
			await ctx.svc.submitIntent(
				intent({ quantity: 0.001, referenceAt: world.clock })
			);
			await ctx.svc.tick();
		}
		expect(ctx.svc.status().killSwitch.global).toBe("stale_data");
		expect(ctx.svc.status().oldestPriceAgeSeconds).toBe(1_200);
	});
});

describe("paper/live lock (ADR-0064 §6)", () => {
	it.each([
		["live", "staging", true],
		["live", "production", false],
		["paper", "production", true],
	] as const)("refuses %s in %s (keys: %s)", (mode, env, hasLiveKeys) => {
		expect(() => assertExecutionLock({ mode, env, hasLiveKeys })).toThrow();
	});

	it.each([
		["paper", "development", false],
		["paper", "production", false],
		["live", "production", true],
	] as const)("allows %s in %s (keys: %s)", (mode, env, hasLiveKeys) => {
		expect(() => assertExecutionLock({ mode, env, hasLiveKeys })).not.toThrow();
	});
});
