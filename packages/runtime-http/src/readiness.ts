import { X509Certificate } from "node:crypto";
import { access, constants, readFile } from "node:fs/promises";
import { withTimeout } from "@trading-model/contracts/retry";
import { DurationMs } from "@trading-model/primitives/primitives";
import type { RequestHandler } from "express";
import type { TlsEnvVars } from "./config/tls-paths";
import { logger } from "./logger";
import { HEALTH_STATUS_OK } from "./response-exception";

export interface ReadinessCheck {
	name: string;
	check: () => Promise<boolean> | boolean;
	/** Bound of this check; keep it under the `timeoutSeconds` of the service's readiness probe. */
	timeoutMs?: DurationMs;
}

/**
 * Local readiness check: the SVID (key, certificate, trust bundle) is readable
 * and the certificate has not expired, so the pod can make mTLS calls. Depends
 * on no other service. A certificate that does not parse (spiffe-helper rewrites
 * it on rotation) falls back to the readability test.
 */
export function svidReadinessCheck(env: TlsEnvVars): ReadinessCheck {
	return {
		name: "svid",
		check: async () => {
			await Promise.all(
				[env.TLS_KEY_PATH, env.TLS_CERT_PATH, env.TLS_CA_PATH].map((path) =>
					access(path, constants.R_OK)
				)
			);
			// biome-ignore lint/plugin: the files were just read OK; a partial write during rotation keeps the R_OK verdict
			try {
				const pem = await readFile(env.TLS_CERT_PATH);
				return new X509Certificate(pem).validToDate.getTime() > Date.now();
			} catch {
				return true;
			}
		},
	};
}

/**
 * Default per-check bound, under the 3 s `timeoutSeconds` of most K8s readiness
 * probes. A check needing longer sets its own `timeoutMs`.
 */
const CHECK_TIMEOUT_MS = DurationMs.of(2000);

/**
 * Mounts a dependency-aware readiness handler at `/health/ready`.
 * Runs every check in parallel, each bounded by its own `timeoutMs`, else by
 * `CHECK_TIMEOUT_MS` (a check that throws or times out is "error"). Returns 200 `{ status: "ok" }` when every
 * check passes, otherwise 503 with the per-dependency results. `/ping` stays
 * a pure liveness endpoint.
 */
export function createReadinessHandler(
	checks: ReadinessCheck[]
): RequestHandler {
	return async (_req, res) => {
		const outcomes = await Promise.allSettled(
			checks.map((check) =>
				withTimeout(
					Promise.resolve().then(check.check),
					check.timeoutMs ?? CHECK_TIMEOUT_MS
				)
			)
		);
		const results: Record<string, "ok" | "error"> = {};
		checks.forEach((check, index) => {
			const outcome = outcomes[index];
			results[check.name] =
				outcome.status === "fulfilled" && outcome.value ? "ok" : "error";
		});
		if (Object.values(results).every((result) => result === "ok")) {
			res.json({ status: HEALTH_STATUS_OK, checks: results });
			return;
		}
		logger.warn("Readiness check failed", { checks: results });
		res.status(503).json({ status: "error", checks: results });
	};
}
