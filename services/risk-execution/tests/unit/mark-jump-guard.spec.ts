import { expect, it } from "@jest/globals";
import { ExecutionContext } from "../../src/application/execution-context";

it.each([
	["applies a normal mark", [105], 105],
	["holds a jump beyond the band", [150], 100],
	["applies a held jump a later read confirms", [150, 151], 151],
	["drops a held jump the next read does not confirm", [150, 101], 101],
	["holds a fall beyond the band", [50], 100],
	["applies a held fall a later read confirms", [50, 49], 49],
])("%s", (_n, reads, expected) => {
	const ctx = new ExecutionContext({ limits: { priceBandPct: 0.01 } } as never);
	ctx.state = { marks: { BTC: { price: 100, at: 1 } } } as never;
	for (const [n, price] of reads.entries()) {
		ctx.markPrices({ BTC: { price, at: n + 2 } });
	}
	expect(ctx.state.marks.BTC.price).toBe(expected);
});
