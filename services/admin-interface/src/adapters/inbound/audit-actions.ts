import { randomUUID } from "node:crypto";
import type { ADMIN_EVENT_VALIDATORS } from "@trading-model/contracts/admin-events";
import { logger } from "@trading-model/runtime-http/logger";
import type { NextFunction, Request, Response } from "express";
import type { z } from "zod";

export type AdminActionRecorded = z.infer<
	(typeof ADMIN_EVENT_VALIDATORS)["admin.action.recorded"]
>;

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Records every non-read request on the audit chain (ADR-0100 §5) once its answer is sent.
 * Mounted after the access guard: `actor` is the one identity that passed it.
 * A publish failure (Redis down) is logged as an error and never blocks or undoes the action.
 */
export function createAuditActions(
	publish: (event: AdminActionRecorded) => Promise<void>,
	actor: string | undefined
) {
	return (req: Request, res: Response, next: NextFunction) => {
		if (!READ_ONLY.has(req.method)) {
			res.on("finish", async () => {
				const action = `${req.method} ${req.path}`;
				try {
					await publish({
						eventId: randomUUID(),
						action,
						params: { query: req.query, body: req.body },
						actor: actor ?? "unknown",
						at: new Date().toISOString(),
						result: res.statusCode < 400 ? "success" : "failure",
						status: res.statusCode,
					});
				} catch (error) {
					logger.error("admin action not recorded in the audit trail", {
						action,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			});
		}
		next();
	};
}
