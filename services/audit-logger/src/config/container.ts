import { S3Client } from "@aws-sdk/client-s3";
import {
	ErrorCode,
	makeErrorCode,
	normalizeError,
} from "@trading-model/contracts/errors";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { retryWithBackoff } from "@trading-model/contracts/retry";
import { createDbConfigFromEnv } from "@trading-model/persistence/mysql-env";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createPool, type Pool } from "mysql2/promise";
import { createMessageHandler } from "../adapters/inbound/subscription/audit-subscriber";
import { S3AnchorStore } from "../adapters/outbound/anchor/s3-anchor-store";
import {
	MySqlAuditChainReader,
	MySqlChainState,
} from "../adapters/outbound/persistence/audit-chain-reader";
import { AuditRepository } from "../adapters/outbound/persistence/audit-repository";
import { ChainAudit } from "../application/audit-chain/chain-audit";
import { ChainAuditScheduler } from "../application/audit-chain/chain-audit-scheduler";
import { createServer } from "../application/server";
import { MS_PER_DAY } from "../domain/audit-chain";
import type { ChainAuditMetricsPort } from "../domain/ports/audit-chain.port";
import { ENV } from "../infrastructure/config/env";
import { createBusClient } from "./broker-setup";
import {
	CHAIN_ANCHORED_SEQUENCE,
	CHAIN_ANCHORING_ENABLED,
	CHAIN_BROKEN,
	CHAIN_LAST_ANCHOR_TIMESTAMP,
	CHAIN_LAST_VERIFICATION_TIMESTAMP,
	CHAIN_VERIFIED_SEQUENCE,
} from "./metrics";

const CHAIN_METRICS: ChainAuditMetricsPort = {
	verified(upTo, broken) {
		CHAIN_BROKEN.set(broken ? 1 : 0);
		CHAIN_VERIFIED_SEQUENCE.set(upTo?.chainSequence ?? 0);
		CHAIN_LAST_VERIFICATION_TIMESTAMP.set(Date.now() / 1000);
	},
	anchored(point) {
		CHAIN_ANCHORED_SEQUENCE.set(point?.chainSequence ?? 0);
		CHAIN_LAST_ANCHOR_TIMESTAMP.set(Date.now() / 1000);
	},
};

export interface ChainAuditSettings {
	retentionDays: number;
	anchorBucket?: string;
	anchorPrefix: string;
	anchorRegion: string;
	/** S3-compatible endpoint; path-style addressing when set. */
	anchorEndpoint?: string;
	/** Refuse to run without an anchor store. */
	anchorRequired: boolean;
}

/** Deadlines of the S3 anchor client: a hung call must not freeze the chain verification. */
const S3_CONNECTION_TIMEOUT_MS = 3000;
const S3_REQUEST_TIMEOUT_MS = 10_000;

/** Verification and anchoring of the audit chain (ADR-0027). */
export function createChainAudit(
	pool: Pool,
	settings: ChainAuditSettings
): ChainAudit {
	const { anchorBucket, anchorEndpoint, retentionDays } = settings;
	if (settings.anchorRequired && !anchorBucket) {
		throw new Error(
			"AUDIT_ANCHOR_REQUIRED is set but AUDIT_ANCHOR_BUCKET is not: the audit trail would not be anchored"
		);
	}
	const anchors = anchorBucket
		? new S3AnchorStore({
				client: new S3Client({
					region: settings.anchorRegion,
					endpoint: anchorEndpoint,
					forcePathStyle: anchorEndpoint !== undefined,
					requestHandler: {
						connectionTimeout: S3_CONNECTION_TIMEOUT_MS,
						requestTimeout: S3_REQUEST_TIMEOUT_MS,
					},
				}),
				bucket: anchorBucket,
				prefix: settings.anchorPrefix,
				retentionDays,
			})
		: null;
	if (!anchors) {
		getLogger().warn(
			"AUDIT_ANCHOR_BUCKET not set — the audit chain is verified but not anchored: a rewrite of the whole chain would go unnoticed"
		);
	}
	CHAIN_ANCHORING_ENABLED.set(anchors ? 1 : 0);
	return new ChainAudit({
		reader: new MySqlAuditChainReader(pool),
		state: new MySqlChainState(pool),
		anchors,
		retentionMs: retentionDays * MS_PER_DAY,
		metrics: CHAIN_METRICS,
	});
}

export function chainAuditSettingsFromEnv(): ChainAuditSettings {
	return {
		retentionDays: ENV.AUDIT_RETENTION_DAYS,
		anchorBucket: ENV.AUDIT_ANCHOR_BUCKET,
		anchorPrefix: ENV.AUDIT_ANCHOR_PREFIX,
		anchorRegion: ENV.AUDIT_ANCHOR_REGION,
		anchorEndpoint: ENV.AUDIT_ANCHOR_ENDPOINT,
		anchorRequired: ENV.AUDIT_ANCHOR_REQUIRED,
	};
}

/** The MySQL pool of the audit trail, from the DB_* settings (DB_SSL_* in K8s). */
export function createAuditPool(): Pool {
	return createPool({
		...createDbConfigFromEnv(),
		connectionLimit: 10,
		// Fail past 100 waiting queries instead of queueing without bound.
		queueLimit: 100,
		connectTimeout: 10_000,
		// DATETIME columns hold UTC: do not follow the container TZ.
		timezone: "Z",
	});
}

export type AuditLoggerApp = Awaited<ReturnType<typeof createAuditLoggerApp>>;

const unavailable = makeErrorCode(
	ErrorCode.Agent,
	HTTP_STATUS.SERVICE_UNAVAILABLE
);

/** Wires the whole service. MySQL is reached in the background: the server listens at once, its routes answer 503 and `/health/ready` fails until it is up. */
export async function createAuditLoggerApp() {
	const pool = createAuditPool();
	let repo: AuditRepository | null = null;
	const ready = retryWithBackoff(
		async () => {
			try {
				await pool.query("SELECT 1 FROM audit_events LIMIT 1");
				const auditRepo = new AuditRepository(pool);
				auditRepo.warmStats();
				repo = auditRepo;
				return createChainAudit(pool, chainAuditSettingsFromEnv());
			} catch (err) {
				getLogger().error("Audit logger database start-up failed, retrying", {
					error: normalizeError(err).message,
				});
				throw err;
			}
		},
		{
			maxRetries: Number.POSITIVE_INFINITY,
			baseDelayMs: DurationMs.of(1000),
			maxDelayMs: DurationMs.of(30_000),
		}
	);
	const notReady = (): never => {
		throw unavailable("Audit database is not ready");
	};
	// A stand-in for the repository: every call is the real one once the database is up.
	const lazyRepo = new Proxy({} as AuditRepository, {
		// `then` stays undefined so the proxy is never mistaken for a thenable.
		get: (_, method: keyof AuditRepository | "then") =>
			method === "then"
				? undefined
				: (...args: unknown[]) =>
						(repo ?? notReady())[method](...(args as [never])),
	});
	const chainAuditScheduler = new ChainAuditScheduler(
		{
			runCycle: async () => (await ready).result?.runCycle(),
		},
		DurationMs.of(ENV.AUDIT_CHAIN_INTERVAL_MS)
	);
	const server = await createServer(lazyRepo, pool, () => repo !== null);
	const { brokerMessage } = await createBusClient(
		createMessageHandler(lazyRepo, ENV.AUDIT_RETENTION_DAYS)
	);
	return {
		server,
		pool,
		brokerMessage,
		chainAuditScheduler,
	};
}
