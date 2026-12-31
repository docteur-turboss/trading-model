import {
	DECISION_EVENT_VALIDATORS,
	DecisionEvent,
} from "@trading-model/contracts/decision-events";
import {
	defineRoute,
	ErrorResponse,
} from "@trading-model/runtime-http/api-route/api-route";
import { z } from "zod";

const Decided =
	DECISION_EVENT_VALIDATORS[DecisionEvent.AllocationDecided].shape;

/**
 * HTTP API of decision-consumer (ADR-0021): the state of the engine in one read.
 * Public through the gateway, scope `read` (ADR-0059, ADR-0100).
 */
export const DECISION_API = {
	engine: defineRoute({
		method: "GET",
		path: "/v1/engine",
		summary:
			"Sectors, analysts, shares, views and the last decision with its time, all from one decision; the reason when no model decides",
		query: z.object({
			level: z.enum(["sectors", "full"]).default("full"),
			sector: z.string().min(1).optional(),
		}),
		responses: {
			200: z.object({
				data: z.discriminatedUnion("decided", [
					z.object({
						decided: z.literal(false),
						reason: z.enum(["no-promoted-model", "no-decision-yet"]),
					}),
					z.object({
						decided: z.literal(true),
						model: z.object({ symbol: z.string(), version: z.string() }),
						bar: Decided.bar,
						decidedAt: z.number().int(),
						sectors: Decided.sectors,
						assets: Decided.assets.optional(),
						cash: Decided.cash.optional(),
						analysts: Decided.analysts.element
							.extend({
								judged: z.number().int().min(0),
								reliability: z.number().min(0).max(1).optional(),
							})
							.array()
							.optional(),
					}),
				]),
			}),
			400: ErrorResponse,
			404: ErrorResponse,
		},
	}),
} as const;
