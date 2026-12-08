import { expect, it } from "@jest/globals";
import { ExecutionContext } from "../../src/application/execution-context";

const context = () => {
	const ctx = new ExecutionContext({ limits: { priceBandPct: 0.01 } } as never);
	ctx.state = { marks: { BTC: { price: 100, at: 1 } } } as never;
	return ctx;
};

it("applies a normal mark", () => {
	const ctx = context();
	ctx.markPrices({ BTC: { price: 105, at: 2 } });
	expect(ctx.state.marks.BTC.price).toBe(105);
});

it("holds a jump beyond the band until a later read confirms it", () => {
	const ctx = context();
	ctx.markPrices({ BTC: { price: 150, at: 2 } });
	expect(ctx.state.marks.BTC.price).toBe(100);
	ctx.markPrices({ BTC: { price: 151, at: 3 } });
	expect(ctx.state.marks.BTC.price).toBe(151);
});

it("drops a held jump the next read does not confirm", () => {
	const ctx = context();
	ctx.markPrices({ BTC: { price: 150, at: 2 } });
	ctx.markPrices({ BTC: { price: 101, at: 3 } });
	expect(ctx.state.marks.BTC.price).toBe(101);
});

it("applies a fall at once: the safe direction", () => {
	const ctx = context();
	ctx.markPrices({ BTC: { price: 50, at: 2 } });
	expect(ctx.state.marks.BTC.price).toBe(50);
});
