import { afterAll, beforeAll } from "@jest/globals";
import { MongoClient } from "mongodb";
import {
	MongoAuditChainReader,
	MongoChainState,
} from "../../src/adapters/outbound/persistence/audit-chain-reader";
import type { DeliveredEnvelope } from "../../src/adapters/outbound/persistence/audit-document-builder";
import { ChainAudit } from "../../src/application/audit-chain/chain-audit";

/** A client on the test MongoDB for the current suite. */
export function mongoClient(): () => MongoClient {
	let client: MongoClient;
	beforeAll(async () => {
		client = await MongoClient.connect(process.env.TEST_MONGO_URI as string);
	});
	afterAll(async () => {
		await client.close();
	});
	return () => client;
}

/** The unanchored chain audit of the trail stored in `client.db(name)`. */
export function chainAuditOf(client: MongoClient, name: string): ChainAudit {
	const db = client.db(name);
	return new ChainAudit({
		reader: new MongoAuditChainReader(db),
		state: new MongoChainState(db),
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
