import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { mountRoute } from "@trading-model/runtime-http/api-route/mount-route";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import { Router } from "express";
import type { EngineState } from "../../../domain/engine-state";
import { DECISION_API } from "./api-routes";

/** Read route of the engine state (DECISION_API). */
export const DECISION_ROUTES = (engine: EngineState): Router => {
	const router = Router();
	mountRoute(router, DECISION_API.engine, ({ query }) => {
		const data = engine.read(query.level, query.sector);
		return data
			? sendResponse({ data }, HTTP_STATUS.OK)
			: sendResponse({ error: "Unknown sector" }, HTTP_STATUS.NOT_FOUND);
	});
	return router;
};
