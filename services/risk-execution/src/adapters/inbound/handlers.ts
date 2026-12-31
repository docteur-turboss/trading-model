import { HTTP_HEADERS } from "@trading-model/contracts/http-headers";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import type { ServiceId } from "@trading-model/primitives/primitives";
import {
	type ApiRouteHandler,
	mountRoute,
} from "@trading-model/runtime-http/api-route/mount-route";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import { type Application, type Request, Router } from "express";
import {
	type IntentResult,
	RearmRefusedError,
	type RiskExecution,
} from "../../application/risk-execution";
import { metricsHandler } from "../../config/metrics";
import type { KillTarget } from "../../domain/accounting";
import { SYSTEM_REASONS } from "../../domain/kill-switch";
import { RISK_API } from "./api-routes";

/** Callers by route (ADR-0064 §1, ADR-0049 §1.3): the ACL lets them in, each route keeps its own. */
const OPERATOR = "risk-execution";
const GATEWAY = "api-gateway";
const CONSUMER = "decision-consumer";

const callerOf = (req: Request): string | null =>
	(req as Request & { callerService?: ServiceId }).callerService ?? null;
/** API key name (ADR-0059): `x-actor`, trusted only from the gateway, which sets it. */
const actorOf = (req: Request): string | null => {
	const actor = req.headers?.[HTTP_HEADERS.X_ACTOR];
	return callerOf(req) === GATEWAY && typeof actor === "string" && actor
		? actor
		: null;
};
const forbidden = (req: Request, ...allowed: string[]) =>
	allowed.includes(callerOf(req) ?? "")
		? null
		: sendResponse(
				{
					error: "Forbidden",
					reason: `only ${allowed.join(", ")} may call this route`,
				},
				HTTP_STATUS.FORBIDDEN
			);

const needsNamedKey = () =>
	sendResponse(
		{
			error: "Forbidden",
			reason: "only api-gateway, for a named API key, may call this route",
		},
		HTTP_STATUS.FORBIDDEN
	);

const adminGuard = (
	req: Request,
	{ scope, symbol }: { scope: "global" | "symbol"; symbol?: string },
	localActor?: string
):
	| { denied: ReturnType<typeof sendResponse> }
	| { actor: string; target: KillTarget } => {
	const actor = actorOf(req) ?? localActor;
	if (!actor) {
		return { denied: needsNamedKey() };
	}
	if (scope === "global") {
		return { actor, target: { scope } };
	}
	return symbol
		? { actor, target: { scope, symbol } }
		: {
				denied: sendResponse(
					{ error: "symbol is required for scope symbol" },
					HTTP_STATUS.BAD_REQUEST
				),
			};
};

/** The `risk_orders_total` outcome of an intent: its status, or rejected:<reason>. */
const outcome = ({ status, reason }: IntentResult) =>
	status === "rejected" ? `rejected:${reason}` : status;

type Handler<Key extends keyof typeof RISK_API> = ApiRouteHandler<
	(typeof RISK_API)[Key]
>;

export function createHandlers(
	risk: RiskExecution,
	emitMetrics: (outcome: string) => void
) {
	const intent: Handler<"intent"> = async ({ body }, req) => {
		const denied = forbidden(req, CONSUMER);
		if (denied) {
			return denied;
		}
		const result = await risk.submitIntent(body);
		emitMetrics(outcome(result));
		return sendResponse(result, HTTP_STATUS.OK);
	};
	const cancel: Handler<"cancel"> = async ({ params }, req) => {
		const denied = forbidden(req, OPERATOR);
		if (denied) {
			return denied;
		}
		const status = await risk.cancel(params.clientOrderId);
		return status === "not_found"
			? sendResponse({ error: "Unknown order" }, HTTP_STATUS.NOT_FOUND)
			: sendResponse({ status }, HTTP_STATUS.OK);
	};
	const position: Handler<"position"> = ({ params }, req) =>
		forbidden(req, CONSUMER) ??
		sendResponse(risk.position(params.symbol), HTTP_STATUS.OK);
	const portfolio: Handler<"portfolio"> = ({ query }, req) =>
		forbidden(req, GATEWAY, OPERATOR) ??
		sendResponse(risk.portfolio(query), HTTP_STATUS.OK);
	const portfolioHistory: Handler<"portfolioHistory"> = ({ query }, req) =>
		forbidden(req, GATEWAY, OPERATOR) ??
		sendResponse(risk.history(query), HTTP_STATUS.OK);
	const riskState: Handler<"riskState"> = (_in, req) =>
		forbidden(req, GATEWAY, OPERATOR) ??
		sendResponse(risk.status(), HTTP_STATUS.OK);
	const adminStatus: Handler<"adminStatus"> = (_in, req) =>
		forbidden(req, OPERATOR) ?? sendResponse(risk.status(), HTTP_STATUS.OK);
	const adminEngage: Handler<"adminEngage"> = async ({ body }, req) => {
		// Break-glass (gateway down): only the pod itself, only engage; not a gateway key name (ADR-0059).
		const guarded = adminGuard(
			req,
			body,
			callerOf(req) === OPERATOR ? "break-glass" : undefined
		);
		if ("denied" in guarded) {
			return guarded.denied;
		}
		if (SYSTEM_REASONS.includes(body.reason)) {
			return sendResponse(
				{ error: "reason is reserved for automatic stops" },
				HTTP_STATUS.BAD_REQUEST
			);
		}
		const { actor, target } = guarded;
		await risk.engage(target, body.reason, actor);
		return sendResponse({ status: "engaged" as const }, HTTP_STATUS.OK);
	};
	const adminRearm: Handler<"adminRearm"> = async ({ body }, req) => {
		const guarded = adminGuard(req, body);
		if ("denied" in guarded) {
			return guarded.denied;
		}
		const { actor, target } = guarded;
		try {
			await risk.rearm(target, body.reason, actor);
		} catch (error) {
			if (!(error instanceof RearmRefusedError)) {
				throw error; // the error middleware answers 5xx
			}
			return sendResponse({ error: error.message }, HTTP_STATUS.FORBIDDEN);
		}
		return sendResponse({ status: "rearmed" as const }, HTTP_STATUS.OK);
	};
	const adminReduce: Handler<"adminReduce"> = async ({ body }, req) => {
		const actor = actorOf(req);
		if (!actor) {
			return needsNamedKey();
		}
		const result = await risk.reduce(
			body.symbol,
			body.quantity,
			actor,
			body.limitPrice
		);
		emitMetrics(outcome(result));
		return sendResponse(result, HTTP_STATUS.OK);
	};
	return {
		intent,
		cancel,
		position,
		portfolio,
		portfolioHistory,
		riskState,
		adminStatus,
		adminEngage,
		adminRearm,
		adminReduce,
	};
}

export function mountRiskRoutes(
	app: Application,
	handlers: ReturnType<typeof createHandlers>
): void {
	const router = Router();
	mountRoute(router, RISK_API.intent, handlers.intent);
	mountRoute(router, RISK_API.cancel, handlers.cancel);
	mountRoute(router, RISK_API.position, handlers.position);
	mountRoute(router, RISK_API.portfolio, handlers.portfolio);
	mountRoute(router, RISK_API.portfolioHistory, handlers.portfolioHistory);
	mountRoute(router, RISK_API.riskState, handlers.riskState);
	mountRoute(router, RISK_API.adminStatus, handlers.adminStatus);
	mountRoute(router, RISK_API.adminEngage, handlers.adminEngage);
	mountRoute(router, RISK_API.adminRearm, handlers.adminRearm);
	mountRoute(router, RISK_API.adminReduce, handlers.adminReduce);
	app.use(router);
	app.get("/metrics", metricsHandler);
}
