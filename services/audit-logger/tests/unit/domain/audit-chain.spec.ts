import { describe, expect, it } from "@jest/globals";
import {
	applicableAnchors,
	type ChainAnchor,
	type ChainedAuditEvent,
	ChainVerifier,
	computeAuditHash,
	hashedContentOf,
} from "../../../src/domain/audit-chain";
import { anchorOf, chainOf } from "../../fixtures/audit-chain";

const LONG_AGO = new Date("2020-01-01T00:00:00Z");

function verify(
	events: ChainedAuditEvent[],
	{
		start = null as ChainedAuditEvent | null,
		anchors = [] as ChainAnchor[],
		expiredBefore = LONG_AGO,
	} = {}
) {
	const verifier = new ChainVerifier({
		start: start && {
			chainSequence: start.chainSequence,
			dataHash: start.dataHash,
		},
		anchors,
		expiredBefore,
	});
	for (const event of events) {
		if (!verifier.check(event)) {
			break;
		}
	}
	return verifier.finish();
}

describe("ChainVerifier", () => {
	it("accepts a valid chain", () => {
		const events = chainOf(5);

		expect(verify(events)).toEqual({
			verifiedUpTo: { chainSequence: 5, dataHash: events[4].dataHash },
			count: 5,
			broken: null,
		});
	});

	it("detects a changed event and stops at it", () => {
		const events = chainOf(5);
		events[1] = { ...events[1], payload: { price: 1 } };

		expect(verify(events)).toEqual({
			verifiedUpTo: { chainSequence: 1, dataHash: events[0].dataHash },
			count: 1,
			broken: "chainSequence 2: dataHash does not match the stored content",
		});
	});

	it("resumes from a verified point", () => {
		const events = chainOf(5);

		expect(verify(events.slice(3), { start: events[2] })).toMatchObject({
			count: 2,
			broken: null,
		});
		expect(verify(events.slice(4), { start: events[2] }).broken).toBe(
			"chainSequence 4 missing (next is 5)"
		);
	});

	describe("anchors", () => {
		it("detects a chain rewritten and rehashed after an anchor", () => {
			const original = chainOf(5);
			const anchors = [anchorOf(original[2])];
			// Event 2 changed, then every hash after it recomputed: the chain
			// holds again, only the anchor tells.
			const rewritten = original.map((event) => ({ ...event }));
			rewritten[1] = { ...rewritten[1], payload: { price: 1 } };
			relink(rewritten);

			expect(verify(rewritten).broken).toBeNull();
			expect(verify(rewritten, { anchors }).broken).toBe(
				"chainSequence 3: differs from the anchor of 2026-10-31T13:00:00.000Z"
			);
		});

		it("detects old events removed before their retention ended", () => {
			const events = chainOf(5);
			const anchors = [anchorOf(events[0])];

			expect(
				verify(events.slice(2), {
					anchors,
					expiredBefore: new Date("2026-10-01T00:00:00Z"),
				}).broken
			).toMatch(/^anchor 1 .* is too recent to have expired/);
			// Anchored before the retention limit: its event may have expired.
			expect(
				verify(events.slice(2), {
					anchors,
					expiredBefore: new Date("2026-11-01T00:00:00Z"),
				}).broken
			).toBeNull();
		});

		it("ignores the anchors up to the resume point", () => {
			const events = chainOf(5);
			const stale = { ...anchorOf(events[1]), dataHash: "0".repeat(64) };

			expect(
				verify(events.slice(3), { start: events[2], anchors: [stale] }).broken
			).toBeNull();
		});
	});
});

describe("applicableAnchors", () => {
	it("drops the anchors an acknowledged loss covers, written before it", () => {
		const before = new Date("2026-10-31T10:00:00Z");
		const after = new Date("2026-10-31T12:00:00Z");
		const anchors: ChainAnchor[] = [
			{ chainSequence: 4, dataHash: "a", anchoredAt: before },
			{ chainSequence: 9, dataHash: "b", anchoredAt: before },
			{ chainSequence: 9, dataHash: "c", anchoredAt: after },
		];
		const acks = [
			{
				fromSequence: 5,
				reason: "restore",
				acknowledgedAt: new Date("2026-10-31T11:00:00Z"),
			},
		];

		expect(
			applicableAnchors(anchors, acks).map((anchor) => anchor.dataHash)
		).toEqual(["a", "c"]);
	});
});

function rehash(event: ChainedAuditEvent): ChainedAuditEvent {
	const { dataHash: _ignored, ...content } = event;
	return { ...content, dataHash: computeAuditHash(content) };
}

/** Recomputes every link and hash after the first event, as a forger would. */
function relink(events: ChainedAuditEvent[]): void {
	for (let i = 1; i < events.length; i++) {
		events[i] = rehash({ ...events[i], previousHash: events[i - 1].dataHash });
	}
}
