import { describe, expect, it, jest } from "@jest/globals";
import { fn } from "../../helpers/mock";

const MOCK_LOGGER = { info: fn(), warn: fn(), error: fn(), debug: fn() };
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => MOCK_LOGGER,
	setLogger: fn(),
}));
jest.mock("../../../src/infrastructure/config/env", () => ({
	ENV: {
		AUDIT_RETENTION_DAYS: 1827,
		AUDIT_ANCHOR_BUCKET: "anchors",
		AUDIT_ANCHOR_PREFIX: "audit-chain/",
		AUDIT_ANCHOR_REGION: "eu-west-3",
		AUDIT_ANCHOR_ENDPOINT: "https://s3.example.test",
		AUDIT_ANCHOR_REQUIRED: true,
	},
}));
const S3_CONFIGS: any[] = [];
jest.mock("@aws-sdk/client-s3", () => {
	const actual = jest.requireActual<any>("@aws-sdk/client-s3");
	return {
		...actual,
		S3Client: class extends actual.S3Client {
			constructor(config: any) {
				super(config);
				S3_CONFIGS.push(config);
			}
		},
	};
});
jest.mock("../../../src/config/broker-setup", () => ({}));
jest.mock("../../../src/application/server", () => ({}));

import type { Pool } from "mysql2/promise";
import promClient from "prom-client";
import { rowOf } from "../../../src/adapters/outbound/persistence/audit-chain-reader";
import {
	type ChainAuditSettings,
	chainAuditSettingsFromEnv,
	createChainAudit,
} from "../../../src/config/container";
import { chainOf } from "../../fixtures/audit-chain";

const DB = { query: jest.fn((..._args: any[]) => [[]]) } as unknown as Pool;
const SETTINGS: ChainAuditSettings = {
	retentionDays: 1827,
	anchorPrefix: "audit-chain/",
	anchorRegion: "us-east-1",
	anchorRequired: false,
};

async function gauge(name: string): Promise<number | undefined> {
	const metric = await promClient.register.getSingleMetric(name)?.get();
	return metric?.values[0]?.value;
}

describe("createChainAudit", () => {
	it("reads its settings from the environment", () => {
		expect(chainAuditSettingsFromEnv()).toEqual({
			retentionDays: 1827,
			anchorBucket: "anchors",
			anchorPrefix: "audit-chain/",
			anchorRegion: "eu-west-3",
			anchorEndpoint: "https://s3.example.test",
			anchorRequired: true,
		});
	});

	it("refuses to run unanchored when anchors are required", () => {
		expect(() =>
			createChainAudit(DB, { ...SETTINGS, anchorRequired: true })
		).toThrow("AUDIT_ANCHOR_REQUIRED is set but AUDIT_ANCHOR_BUCKET is not");
	});

	it("verifies only, and says so, without a bucket", async () => {
		createChainAudit(DB, SETTINGS);

		expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(
			expect.stringContaining("AUDIT_ANCHOR_BUCKET not set")
		);
		expect(await gauge("audit_chain_anchoring_enabled")).toBe(0);
	});

	it("anchors in the bucket when one is set", async () => {
		createChainAudit(DB, {
			...SETTINGS,
			anchorBucket: "anchors",
			anchorEndpoint: "https://s3.example.test",
		});

		expect(await gauge("audit_chain_anchoring_enabled")).toBe(1);
		expect(S3_CONFIGS[S3_CONFIGS.length - 1].requestHandler).toEqual({
			connectionTimeout: 3000,
			requestTimeout: 10_000,
		});
	});

	it("publishes the verification and anchoring metrics", async () => {
		const [event] = chainOf(1);
		const values = rowOf({ ...event, ttl: new Date() } as never);
		const columns = [
			"chain_sequence",
			"received_at",
			"expires_at",
			"data_hash",
			"previous_hash",
			"topic",
			"event_type",
			"publisher",
			"instance_id",
			"message_id",
			"correlation_id",
			"payload",
		];
		const row = Object.fromEntries(columns.map((c, i) => [c, values[i]]));
		const db = {
			query: async (sql: string) =>
				sql.includes("chain_sequence > ?")
					? [[row]]
					: sql.includes("DESC LIMIT 1")
						? [[row]]
						: [[]],
		} as unknown as Pool;

		await createChainAudit(db, SETTINGS).runCycle();

		expect(await gauge("audit_chain_broken")).toBe(0);
		expect(await gauge("audit_chain_verified_sequence")).toBe(1);
		expect(
			await gauge("audit_chain_last_verification_timestamp")
		).toBeGreaterThan(0);
	});
});
