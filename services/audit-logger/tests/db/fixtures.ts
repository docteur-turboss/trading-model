import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach } from "@jest/globals";
import { createPool, type Pool } from "mysql2/promise";
import {
	MySqlAuditChainReader,
	MySqlChainState,
} from "../../src/adapters/outbound/persistence/audit-chain-reader";
import type { DeliveredEnvelope } from "../../src/adapters/outbound/persistence/audit-document-builder";
import { ChainAudit } from "../../src/application/audit-chain/chain-audit";

const SCHEMA = readFileSync(
	join(__dirname, "../../../../scripts/migrations/017_add_audit_trail.up.sql"),
	"utf8"
);

/** DB_* of the test MySQL, as createDbConfigFromEnv reads them. */
export function dbEnv(): Record<string, string> {
	const uri = new URL(process.env.TEST_MYSQL_URI as string);
	return {
		DB_HOST: uri.hostname,
		DB_PORT: uri.port,
		DB_USER: decodeURIComponent(uri.username),
		DB_PASSWORD: decodeURIComponent(uri.password),
		DB_NAME: uri.pathname.slice(1),
		// The Testcontainers MySQL has no TLS.
		DB_ALLOW_PUBLIC_KEY_RETRIEVAL: "true",
	};
}

/** A pool on the test MySQL, as the service opens it. */
export function poolOf(): Pool {
	return createPool({
		uri: process.env.TEST_MYSQL_URI,
		allowPublicKeyRetrieval: true,
		timezone: "Z",
		multipleStatements: true,
	});
}

/** A pool for the suite; the audit tables of migration 017 are empty before each test. */
export function auditDb(): () => Pool {
	let pool: Pool;
	beforeAll(() => {
		pool = poolOf();
	});
	beforeEach(async () => {
		await pool.query("DROP TABLE IF EXISTS audit_events, audit_chain_state");
		await pool.query(SCHEMA);
	});
	afterAll(async () => {
		await pool.end();
	});
	return () => pool;
}

/** The unanchored chain audit of the trail in `pool`. */
export function chainAuditOf(pool: Pool): ChainAudit {
	return new ChainAudit({
		reader: new MySqlAuditChainReader(pool),
		state: new MySqlChainState(pool),
		anchors: null,
		retentionMs: 1827 * 86_400_000,
		metrics: { verified: () => undefined, anchored: () => undefined },
	});
}

export function envelope(i: number, correlationId?: string): DeliveredEnvelope {
	return {
		payload: { symbol: "BTCUSDT", price: 65000.5 + i, volume: i },
		metadata: {
			topic: "market.data",
			messageId: `msg-${i}`,
			emittedAt: new Date(Date.UTC(2026, 9, 31, 12, 0, i)).toISOString(),
			publisher: { serviceName: "financial-scraper", instanceId: "fs-1" },
			...(correlationId ? { correlationId } : {}),
		},
	} as unknown as DeliveredEnvelope;
}
