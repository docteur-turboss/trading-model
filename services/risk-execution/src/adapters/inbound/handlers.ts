import { HTTP_HEADERS } from "@trading-model/contracts/http-headers";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import {
	type ApiRouteHandler,
	mountRoute,
} from "@trading-model/runtime-http/api-route/mount-route";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import { extractCanonicalServiceName } from "@trading-model/runtime-http/spiffe";
import { type Application, type Request, Router } from "express";
import {
	RearmRefusedError,
	type RiskExecution,
} from "../../application/risk-execution";
import { metricsHandler } from "../../config/metrics";
import type { KillTarget } from "../../domain/accounting";
import { RISK_API } from "./api-routes";

/** Callers by route (ADR-0064 §1): the ACL lets them in, each route keeps its own. */
const OPERATOR = "risk-execution";
const GATEWAY = "api-gateway";

const callerOf = (req: Request): string | null => {
	const identity = (req as Request & { clientIdentity?: string })
		.clientIdentity;
	return identity?.includes("spiffe://")
		? extractCanonicalServiceName(identity)
		: null;
};
/** API key name (ADR-0059): `x-actor`, trusted only from the gateway, which sets it. */
const actorOf = (req: Request): string | null => {
	const actor = req.headers?.[HTTP_HEADERS.X_ACTOR];
	return callerOf(req) === GATEWAY && typeof actor === "string" && actor
		? actor
		: null;
};
const killTarget = (body: {
	scope: "global" | "symbol";
	symbol?: string;
}): KillTarget | null =>
	body.scope === "global"
		? { scope: "global" }
		: body.symbol
			? { scope: "symbol", symbol: body.symbol }
			: null;
const scopeError = () =>
	sendResponse(
		{ error: "symbol is required for scope symbol" },
		HTTP_STATUS.BAD_REQUEST
	);
const forbidden = (req: Request, ...allowed: string[]) =>
	allowed.includes(callerOf(req) ?? "")
		? null
		: sendResponse(
				{
					error: "Forbidden",
					reason: allowed.length
						? `only ${allowed.join(", ")} may call this route`
						: "no caller is allowed on this route yet",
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
	body: Parameters<typeof killTarget>[0]
):
	| { denied: ReturnType<typeof scopeError> }
	| { actor: string; target: KillTarget } => {
	const actor = actorOf(req);
	if (!actor) {
		return { denied: needsNamedKey() };
	}
	const target = killTarget(body);
	return target ? { actor, target } : { denied: scopeError() };
};

type Handler<Key extends keyof typeof RISK_API> = ApiRouteHandler<
	(typeof RISK_API)[Key]
>;

/**
 * @param decisionConsumers identities allowed to send intents (the container
 * passes decision-consumer), each with its own identity and ACL entry (ADR-0049 §1.3).
 */
export function createHandlers(
	risk: RiskExecution,
	emitMetrics: (outcome: string) => void,
	decisionConsumers: readonly string[] = []
) {
	const intent: Handler<"intent"> = async ({ body }, req) => {
		const denied = forbidden(req, ...decisionConsumers);
		if (denied) {
			return denied;
		}
		const result = await risk.submitIntent(body);
		emitMetrics(
			result.status === "rejected" ? `rejected:${result.reason}` : result.status
		);
		return sendResponse(result, HTTP_STATUS.OK);
	};
	const cancel: Handler<"cancel"> = async ({ params }, req) => {
		const denied = forbidden(req, ...decisionConsumers, OPERATOR);
		if (denied) {
			return denied;
		}
		const status = await risk.cancel(params.clientOrderId);
		return status === "not_found"
			? sendResponse({ error: "Unknown order" }, HTTP_STATUS.NOT_FOUND)
			: sendResponse({ status }, HTTP_STATUS.OK);
	};
	const position: Handler<"position"> = ({ params }, req) =>
		forbidden(req, ...decisionConsumers) ??
		sendResponse(
			{
				symbol: params.symbol,
				quantity: risk.status().positions[params.symbol] ?? 0,
			},
			HTTP_STATUS.OK
		);
	const adminStatus: Handler<"adminStatus"> = (_in, req) =>
		forbidden(req, OPERATOR) ?? sendResponse(risk.status(), HTTP_STATUS.OK);
	const adminEngage: Handler<"adminEngage"> = async ({ body }, req) => {
		const guarded = adminGuard(req, body);
		if ("denied" in guarded) {
			return guarded.denied;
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
		emitMetrics(
			result.status === "rejected" ? `rejected:${result.reason}` : result.status
		);
		return sendResponse(result, HTTP_STATUS.OK);
	};
	return {
		intent,
		cancel,
		position,
		adminStatus,
		adminEngage,
		adminRearm,
		adminReduce,
	};
}

/** The risk API and `/metrics` on `app`. */
export function mountRiskRoutes(
	app: Application,
	handlers: ReturnType<typeof createHandlers>
): void {
	const router = Router();
	mountRoute(router, RISK_API.intent, handlers.intent);
	mountRoute(router, RISK_API.cancel, handlers.cancel);
	mountRoute(router, RISK_API.position, handlers.position);
	mountRoute(router, RISK_API.adminStatus, handlers.adminStatus);
	mountRoute(router, RISK_API.adminEngage, handlers.adminEngage);
	mountRoute(router, RISK_API.adminRearm, handlers.adminRearm);
	mountRoute(router, RISK_API.adminReduce, handlers.adminReduce);
	app.use(router);
	app.get("/metrics", metricsHandler);
}
