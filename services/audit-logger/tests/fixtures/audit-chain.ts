import {
	type ChainAnchor,
	type ChainedAuditEvent,
	computeAuditHash,
} from "../../src/domain/audit-chain";

/**
 * A valid chain of `count` events from `first`, as audit-logger stores them
 * (metadata keys in the builder's order). Odd sequences have no
 * correlationId. `tag` makes other events with the same sequences.
 */
export function chainOf(
	count: number,
	{ first = 1, previousHash = "", tag = "" } = {}
): ChainedAuditEvent[] {
	const events: ChainedAuditEvent[] = [];
	let previous = previousHash;
	for (
		let chainSequence = first;
		chainSequence < first + count;
		chainSequence++
	) {
		const withCorrelation = chainSequence % 2 === 0;
		const metadata = {
			topic: "market.data",
			eventType: "market.data",
			publisher: "financial-scraper",
			instanceId: "fs-1",
			messageId: `msg-${chainSequence}`,
			...(withCorrelation ? { correlationId: `corr-${chainSequence}` } : {}),
		};
		const event = {
			receivedAt: new Date(Date.UTC(2026, 9, 31, 12, 0, chainSequence)),
			metadata,
			payload: { price: 65000.5 + chainSequence, levels: [1, 2.5], tag },
			previousHash: previous,
			chainSequence,
		};
		const dataHash = computeAuditHash(event);
		events.push({ ...event, dataHash });
		previous = dataHash;
	}
	return events;
}

export function anchorOf(
	event: ChainedAuditEvent,
	anchoredAt = new Date("2026-10-31T13:00:00Z")
): ChainAnchor {
	return {
		chainSequence: event.chainSequence,
		dataHash: event.dataHash,
		anchoredAt,
	};
}
