import { describe, expect, it, jest } from "@jest/globals";
import { Intent } from "@trading-model/contracts/order-intent";
import { RISK_API } from "../../src/adapters/inbound/api-routes";
import { createHandlers } from "../../src/adapters/inbound/handlers";
import {
	RearmRefusedError,
	type RiskExecution,
} from "../../src/application/risk-execution";
import { caller, input, viaGateway } from "../risk-fixture";

const mock = (impl: (...args: any[]) => any) => jest.fn(impl);

function build() {
	const risk = {
		submitIntent: mock(async () => ({
			status: "rejected",
			reason: "kill_switch",
			clientOrderId: "rx-1",
		})),
		cancel: mock(async (id: string) =>
			id === "none" ? "not_found" : "cancelled"
		),
		status: mock(() => ({
			mode: "paper",
			ready: true,
			positions: { BTCUSDT: 0.4 },
		})),
		position: mock((symbol) => ({
			symbol,
			quantity: symbol === "BTCUSDT" ? 0.4 : 0,
		})),
		portfolio: mock(() => ({ positions: [] })),
		history: mock(() => ({ unreadable: false, days: [] })),
		engage: mock(async () => undefined),
		rearm: mock(async () => undefined),
		reduce: mock(async () => ({
			status: "filled",
			clientOrderId: "rx-reduce-1",
		})),
	};
	const metrics = jest.fn<(outcome: string) => void>();
	const h = createHandlers(risk as unknown as RiskExecution, metrics);
	/** Response of `route` called by `who`. */
	const call = async (
		route: keyof typeof h,
		who: never,
		body?: unknown,
		params?: unknown
	) => (await h[route](input(body, params), who)) as any;
	const status = async (...args: Parameters<typeof call>) =>
		(await call(...args)).status;
	return { risk, metrics, h, call, status };
}

describe("risk-execution routes: each caller only reaches its own routes (ADR-0064 §1)", () => {
	it("intents: the decision consumer only", async () => {
		const { status, risk, metrics } = build();
		const send = (who: string) =>
			status("intent", caller(who), { decisionId: "d" });
		expect([await send("api-gateway"), await send("risk-execution")]).toEqual([
			403, 403,
		]);
		expect(risk.submitIntent).not.toHaveBeenCalled();
		expect(await send("decision-consumer")).toBe(200);
		expect(metrics).toHaveBeenCalledWith("rejected:kill_switch");
	});

	it("intent schema: a decisionId over 128 characters is refused", () => {
		const { decisionId } = Intent.shape;
		expect(decisionId.safeParse("x".repeat(128)).success).toBe(true);
		expect(decisionId.safeParse("x".repeat(129)).success).toBe(false);
	});

	it("a request without a SPIFFE identity is refused", async () => {
		expect(await build().status("intent", {} as never, {})).toBe(403);
	});

	it("admin routes: the service's own identity only, the consumer cannot read, engage or re-arm", async () => {
		const { status, risk } = build();
		const engage = { scope: "global" as const, reason: "x" };
		const reduce = { symbol: "BTCUSDT", quantity: 0.1 };
		const consumer = caller("decision-consumer");
		const self = caller("risk-execution");
		expect([
			await status("adminStatus", consumer),
			await status("adminEngage", consumer, engage),
			await status("adminRearm", consumer, engage),
			await status("adminStatus", self),
			await status("adminEngage", self, engage),
			await status("adminRearm", self, engage),
			await status("adminReduce", self, reduce),
			await status("adminEngage", viaGateway(), engage),
			await status("adminEngage", viaGateway("alice"), engage),
			await status("adminReduce", consumer, reduce),
			await status("adminReduce", viaGateway(), reduce),
			await status("adminReduce", viaGateway("alice"), reduce),
		]).toEqual([403, 403, 403, 200, 200, 403, 403, 403, 200, 403, 403, 200]);
		expect(risk.engage.mock.calls).toEqual([
			[{ scope: "global" }, "x", "break-glass"],
			[{ scope: "global" }, "x", "alice"],
		]);
		expect(risk.reduce.mock.calls).toEqual([
			["BTCUSDT", 0.1, "alice", undefined],
		]);
	});

	it("a symbol scope needs a symbol, and a refused re-arming is a 403", async () => {
		const { status, risk } = build();
		const noSymbol = { scope: "symbol" as const, reason: "x" };
		const global = { scope: "global" as const, reason: "x" };
		expect([
			await status("adminEngage", viaGateway("op"), noSymbol),
			await status("adminRearm", viaGateway("op"), noSymbol),
			await status("adminEngage", viaGateway("op"), {
				scope: "global",
				reason: "drawdown",
			}),
		]).toEqual([400, 400, 400]);
		expect(risk.engage).not.toHaveBeenCalled();
		const parses = (symbol: string) => [
			RISK_API.adminEngage.body.safeParse({ ...noSymbol, symbol }).success,
			RISK_API.intent.body.shape.symbol.safeParse(symbol).success,
		];
		expect(["constructor", "__proto__", "btc/usdt"].map(parses)).toEqual(
			new Array(3).fill([false, false])
		);
		expect(parses("BTCUSDT")).toEqual([true, true]);
		risk.rearm.mockRejectedValueOnce(
			new RearmRefusedError("Only the owner re-arms after the drawdown stop")
		);
		expect(await status("adminRearm", viaGateway("op"), global)).toBe(403);
		risk.rearm.mockRejectedValueOnce(new Error("disk full"));
		await expect(
			status("adminRearm", viaGateway("op"), global)
		).rejects.toThrow("disk full");
		expect(await status("adminRearm", viaGateway("op-02"), global)).toBe(200);
	});

	it("position: the consumer only, 0 when flat", async () => {
		const { call } = build();
		const read = (symbol: string, who: string) =>
			call("position", caller(who), undefined, { symbol });
		expect((await read("BTCUSDT", "risk-execution")).status).toBe(403);
		expect((await read("BTCUSDT", "api-gateway")).status).toBe(403);
		const ok = await read("BTCUSDT", "decision-consumer");
		expect([ok.status, ok.data]).toEqual([
			200,
			{ symbol: "BTCUSDT", quantity: 0.4 },
		]);
		expect((await read("ETHUSDT", "decision-consumer")).data.quantity).toBe(0);
		expect(
			["__proto__", "constructor"].map(
				(symbol) => RISK_API.position.params.safeParse({ symbol }).success
			)
		).toEqual([false, false]);
	});

	it("portfolio: the gateway and the pod only, never the consumer", async () => {
		const { status } = build();
		const read = (who: string) =>
			status("portfolio", caller(who), undefined, undefined);
		expect([
			await read("api-gateway"),
			await read("risk-execution"),
			await read("decision-consumer"),
		]).toEqual([200, 200, 403]);
	});

	it("portfolioHistory: the gateway and the pod only, never the consumer", async () => {
		const { status } = build();
		const read = (who: string) =>
			status("portfolioHistory", caller(who), undefined, undefined);
		expect([
			await read("api-gateway"),
			await read("risk-execution"),
			await read("decision-consumer"),
		]).toEqual([200, 200, 403]);
	});

	it("riskState: the gateway and the pod only, never the consumer", async () => {
		const { status } = build();
		const read = (who: string) =>
			status("riskState", caller(who), undefined, undefined);
		expect([
			await read("api-gateway"),
			await read("risk-execution"),
			await read("decision-consumer"),
		]).toEqual([200, 200, 403]);
	});

	it("cancel: the operator only, 404 for an unknown order", async () => {
		const { status } = build();
		const cancel = (clientOrderId: string, who: string) =>
			status("cancel", caller(who), undefined, { clientOrderId });
		expect([
			await cancel("rx-1", "api-gateway"),
			await cancel("rx-1", "decision-consumer"),
			await cancel("rx-1", "risk-execution"),
			await cancel("none", "risk-execution"),
		]).toEqual([403, 403, 200, 404]);
	});
});
