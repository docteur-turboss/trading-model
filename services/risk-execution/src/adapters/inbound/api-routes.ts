import { PositionRead } from "@trading-model/contracts/http-reads";
import {
	InstrumentSymbol,
	Intent,
} from "@trading-model/contracts/order-intent";
import {
	defineRoute,
	ErrorResponse,
} from "@trading-model/runtime-http/api-route/api-route";
import { z } from "zod";

const Result = z.object({
	status: z.string(),
	clientOrderId: z.string(),
	reason: z.string().optional(),
});
// A duplicate also carries the first order; `adminReduce` never produces one.
const IntentAnswer = Result.extend({
	original: Result.pick({ status: true, reason: true }).optional(),
});
const Scope = z.object({
	scope: z.enum(["global", "symbol"]),
	symbol: InstrumentSymbol.optional(),
	reason: z.string().min(1),
});

const PortfolioPosition = z.object({
	symbol: z.string(),
	quantity: z.number(),
	/** Last mark; null when the symbol was never priced. */
	price: z.number().nullable(),
	value: z.number().nullable(),
	priceAt: z.iso.datetime().nullable(),
	/** The mark is older than its tolerance, or missing. */
	stale: z.boolean(),
	/** Registry sector; null when the symbol has no `binance` alias there (`sectors.status` set) or every sector is unknown. */
	sector: z.string().nullable(),
});

/**
 * Service-to-service API of risk-execution. `intents` and `cancel` never go in
 * PUBLIC_ROUTES (ADR-0064 §1); `adminEngage`, `adminRearm` and `adminReduce` do, scope `risk:admin` (`adminRearm`: `risk:rearm`), and the
 * actor is the API key name the gateway sets in `x-actor` (ADR-0059). `adminStatus`: the pod.
 */
export const RISK_API = {
	intent: defineRoute({
		method: "POST",
		path: "/intents",
		summary: "Submit an order intent: pre-trade checks, then the broker",
		body: Intent,
		responses: { 200: IntentAnswer, 400: ErrorResponse, 403: ErrorResponse },
	}),
	cancel: defineRoute({
		method: "POST",
		path: "/orders/:clientOrderId/cancel",
		summary: "Cancel an open order (allowed while the kill switch is on)",
		params: z.object({ clientOrderId: z.string().min(1) }),
		responses: {
			200: z.object({ status: z.string() }),
			403: ErrorResponse,
			404: ErrorResponse,
		},
	}),
	position: defineRoute({
		method: "GET",
		path: "/positions/:symbol",
		summary:
			"Real paper position of a symbol (0 when flat) and its open quantities: the consumer sizes orders on it",
		params: z.object({ symbol: InstrumentSymbol }),
		responses: {
			200: PositionRead,
			400: ErrorResponse,
			403: ErrorResponse,
		},
	}),
	portfolio: defineRoute({
		method: "GET",
		path: "/v1/portfolio",
		summary:
			"Paper portfolio: cash, valued positions with their sector (paged by symbol), equity, day P&L and the age of the data and of the sectors",
		query: z.object({
			after: InstrumentSymbol.optional(),
			limit: z.coerce.number().int().min(1).max(500).default(100),
		}),
		responses: {
			200: z.object({
				asOf: z.iso.datetime(),
				cash: z.number(),
				equity: z.number(),
				dailyPnl: z.number(),
				/** An open position (any page) has a stale or missing mark. */
				stale: z.boolean(),
				/** Where the sectors come from: `fresh` registry read, `copy` of `at` (scraper unreachable), `unknown` (unreachable, no copy). */
				sectors: z.object({
					status: z.enum(["fresh", "copy", "unknown"]),
					at: z.iso.datetime().nullable(),
				}),
				positions: z.array(PortfolioPosition),
				/** Pass as `after` for the next page; null on the last. */
				nextCursor: z.string().nullable(),
			}),
			400: ErrorResponse,
			403: ErrorResponse,
		},
	}),
	portfolioHistory: defineRoute({
		method: "GET",
		path: "/v1/portfolio/history",
		summary:
			"Daily portfolio statement (equity, cash, invested, gain, loss, worst drawdown, fees, exposure, orders filled and refused) between two UTC dates, oldest first, with the totals of the period; a day not recorded is absent",
		query: z.object({
			from: z.iso.date().optional(),
			to: z.iso.date().optional(),
		}),
		responses: {
			200: z.object({
				/** The file cannot be read: it is left as it is and nothing is recorded. */
				unreadable: z.boolean(),
				days: z.array(
					z.object({
						date: z.iso.date(),
						equity: z.number(),
						cash: z.number(),
						invested: z.number(),
						gain: z.number(),
						loss: z.number(),
						worstDrawdown: z.number(),
						fees: z.number(),
						/** Invested over equity at the day's last record (0 when equity is not positive). */
						exposure: z.number(),
						/** Orders that reached `filled`, and orders refused (pre-trade or broker), that day. */
						ordersFilled: z.number().int(),
						ordersRejected: z.number().int(),
					})
				),
				/** Over the days returned: summed fees and orders, mean of their `exposure`. */
				totals: z.object({
					fees: z.number(),
					averageExposure: z.number(),
					ordersFilled: z.number().int(),
					ordersRejected: z.number().int(),
				}),
			}),
			400: ErrorResponse,
			403: ErrorResponse,
		},
	}),
	riskState: defineRoute({
		method: "GET",
		path: "/v1/risk-state",
		summary:
			"Read-only risk state: mode, limits and the value reached, kill switch (global and per symbol, with reason), open orders",
		responses: {
			200: z.looseObject({
				mode: z.enum(["paper", "live"]),
				limits: z.record(z.string(), z.unknown()),
				killSwitch: z.object({
					global: z.string().nullable(),
					symbols: z.record(z.string(), z.string()),
				}),
				openOrders: z.number(),
			}),
			403: ErrorResponse,
		},
	}),
	adminStatus: defineRoute({
		method: "GET",
		path: "/admin/status",
		summary: "Mode, kill switch, equity and open orders",
		responses: {
			200: z.looseObject({
				mode: z.enum(["paper", "live"]),
				ready: z.boolean(),
			}),
			403: ErrorResponse,
		},
	}),
	adminEngage: defineRoute({
		method: "POST",
		path: "/v1/admin/kill-switch",
		summary: "Engage the global or a per-symbol kill switch",
		body: Scope,
		responses: {
			200: z.object({ status: z.literal("engaged") }),
			400: ErrorResponse,
			403: ErrorResponse,
		},
	}),
	adminRearm: defineRoute({
		method: "POST",
		path: "/v1/admin/kill-switch/rearm",
		summary: "Re-arm by hand: the only way to switch it off",
		body: Scope,
		responses: {
			200: z.object({ status: z.literal("rearmed") }),
			400: ErrorResponse,
			403: ErrorResponse,
		},
	}),
	adminReduce: defineRoute({
		method: "POST",
		path: "/v1/admin/reduce",
		summary:
			"Sell at most the position net of open sells: the only order the kill switch lets through (policy §4.1)",
		body: Intent.pick({ symbol: true, quantity: true, limitPrice: true }),
		responses: { 200: Result, 400: ErrorResponse, 403: ErrorResponse },
	}),
} as const;
