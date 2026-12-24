import { z } from "zod";

/** A tradable instrument, in the format of the scraper's symbols (`BTCUSDT`, `AAPL`). */
export const InstrumentSymbol = z.string().regex(/^[A-Z0-9]{1,32}$/);

/** Model symbol of the orders the promoted allocator decides for any instrument (ADR-0076 §8, ADR-0064); its manifest is the admission. */
export const ALLOCATOR_MODEL_SYMBOL = "allocator.default";

/** Body of risk-execution `POST /intents`, sent by the decision consumer (ADR-0064 §1). */
export const Intent = z.object({
	decisionId: z.string().min(1).max(128),
	symbol: InstrumentSymbol,
	side: z.enum(["buy", "sell"]),
	quantity: z.number().positive(),
	limitPrice: z.number().positive().optional(),
	referencePrice: z.number().positive(),
	referenceAt: z.number().int().positive(),
	model: z.object({
		symbol: InstrumentSymbol.or(z.literal(ALLOCATOR_MODEL_SYMBOL)),
		version: z.string().min(1),
	}),
	allowRepeat: z.boolean().optional(),
});
export type Intent = z.infer<typeof Intent>;

/** Answer of risk-execution `POST /intents` as the decision consumer reads it: a rejection is a result. */
export const IntentResult = z.object({
	status: z.string(),
	clientOrderId: z.string(),
	reason: z.string().optional(),
	original: z
		.object({ status: z.string(), reason: z.string().optional() })
		.optional(),
});
export type IntentResult = z.infer<typeof IntentResult>;

/** Float residue of a closed position: a position above `-POSITION_EPSILON` is flat, never a short. */
export const POSITION_EPSILON = 1e-12;

/** Hard ceilings of the per-order caps (ADR-0064 §2): code, not configuration. */
export const ORDER_LIMIT_CEILINGS = {
	orderNotionalPct: 0.1,
	priceBandPct: 0.05,
} as const;

const upTo = (max: number) => z.number().positive().max(max);

/** Per-order caps of risk-execution `RISK_LIMITS_JSON`, also read by the decision consumer to size its orders; above a ceiling refuses to start. */
export const PerOrderLimits = z.object({
	orderNotionalPct: upTo(ORDER_LIMIT_CEILINGS.orderNotionalPct).default(0.05),
	priceBandPct: upTo(ORDER_LIMIT_CEILINGS.priceBandPct).default(0.01),
});

/** The limit an order without one is sent with: marketable, at the far end of the price band (ADR-0064 §2). */
export const marketableLimit = (
	side: Intent["side"],
	market: number,
	{ priceBandPct }: { priceBandPct: number }
): number => market * (side === "buy" ? 1 + priceBandPct : 1 - priceBandPct);

/** Worst buy price over the reference price: risk-execution accepts a market up to `1 / (1 - band)` of it (`price_gap`), then sends the marketable limit. */
export const worstPriceFactor = (priceBandPct: number): number =>
	marketableLimit("buy", 1, { priceBandPct }) / (1 - priceBandPct);

/** Order life cycle of ADR-0064 §3. */
export type OrderStatus =
	| "received"
	| "rejected"
	| "accepted"
	| "submitted"
	| "acknowledged"
	| "broker_rejected"
	| "unknown"
	| "partially_filled"
	| "filled"
	| "cancel_requested"
	| "cancelled"
	| "expired";

export interface Order {
	clientOrderId: string;
	decisionId: string;
	symbol: string;
	side: "buy" | "sell";
	quantity: number;
	limitPrice?: number;
	referencePrice: number;
	status: OrderStatus;
	filledQty: number;
	/** Cumulative notional and fee of the broker fills, never derived from `quantity`. */
	quoteQty: number;
	fee: number;
	createdAt: number;
	reason?: string;
	mode: "paper" | "live";
	/** Version of the intent's model; absent on an order recorded before it was kept. */
	modelVersion?: string;
	/** Operator who asked for it (`POST /v1/admin/reduce`); absent for a model intent. */
	actor?: string;
}
