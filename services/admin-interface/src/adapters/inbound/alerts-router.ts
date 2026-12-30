import { logger } from "@trading-model/runtime-http/logger";
import { type Request, type Response, Router } from "express";
import type { createAlertmanagerAlerts } from "../outbound/alertmanager-alerts";

/** `GET /api/alerts`: firing alerts. 502 when Alertmanager is unreachable: never an empty list. */
export function createAlertsRouter(
	alerts: ReturnType<typeof createAlertmanagerAlerts>
): Router {
	const router = Router();
	router.get("/api/alerts", async (_req: Request, res: Response) => {
		try {
			res.json({ alerts: await alerts.get() });
		} catch (err) {
			logger.warn("Alertmanager read failed", {
				reason: (err as Error).message,
			});
			res.status(502).json({ error: "Alertmanager unreachable" });
		}
	});
	return router;
}
