import { logger } from "@trading-model/runtime-http/logger";
import { type Request, type Response, Router } from "express";
import type { createAlertmanagerAlerts } from "../outbound/alertmanager-alerts";
import type { createLokiLogs } from "../outbound/loki-logs";

/**
 * `GET /api/alerts`: firing alerts. 502 when Alertmanager is unreachable: never an empty list.
 * `GET /api/alerts/:fingerprint/logs`: log lines of the alert's service around its start; the
 * fingerprint only selects a firing alert, the Loki query is never taken from the request.
 */
export function createAlertsRouter(
	alerts: ReturnType<typeof createAlertmanagerAlerts>,
	logs: ReturnType<typeof createLokiLogs>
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
	router.get(
		"/api/alerts/:fingerprint/logs",
		async (req: Request, res: Response) => {
			let alert: Awaited<ReturnType<typeof alerts.get>>[number] | undefined;
			try {
				alert = (await alerts.get()).find(
					(item) => item.fingerprint === req.params.fingerprint
				);
			} catch (err) {
				logger.warn("Alertmanager read failed", {
					reason: (err as Error).message,
				});
				res.status(502).json({ error: "Alertmanager unreachable" });
				return;
			}
			if (!alert) {
				res.status(404).json({ error: "Alert not firing" });
				return;
			}
			if (!alert.service) {
				res.json({ service: null, lines: [] });
				return;
			}
			try {
				res.json({
					service: alert.service,
					lines: await logs.around(alert.service, alert.startsAt),
				});
			} catch (err) {
				logger.warn("Loki read failed", { reason: (err as Error).message });
				res.status(502).json({ error: "Loki unreachable" });
			}
		}
	);
	return router;
}
