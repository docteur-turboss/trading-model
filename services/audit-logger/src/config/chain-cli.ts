import {
	chainAuditSettingsFromEnv,
	createAuditPool,
	createChainAudit,
} from "./container";

/** The chain of the operator CLI: opens MySQL with the service's settings and closes it after use. */
export function openChainCli() {
	const pool = createAuditPool();
	return Promise.resolve({
		audit: createChainAudit(pool, chainAuditSettingsFromEnv()),
		close: () => pool.end(),
	});
}
