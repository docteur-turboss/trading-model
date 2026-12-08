import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "@jest/globals";
import {
	type ChainedAuditEvent,
	ChainVerifier,
} from "../../../src/domain/audit-chain";
import { chainOf } from "../../fixtures/audit-chain";

/** The mongosh verifier of the restore drills and auditors. */
const SCRIPT = readFileSync(
	join(__dirname, "../../../../../tests/backup/audit-chain.js"),
	"utf8"
);

/** Runs tests/backup/audit-chain.js on `events`, with a minimal mongosh `db`. */
function runScript(events: ChainedAuditEvent[]): {
	broken: string | null;
	count: number;
} {
	const printed: string[] = [];
	const db = {
		getSiblingDB: () => ({
			audit_events: {
				find: () => ({
					sort: () => ({
						forEach: (fn: (event: ChainedAuditEvent) => void) => {
							for (const event of [...events].sort(
								(left, right) => left.chainSequence - right.chainSequence
							)) {
								fn(event);
							}
						},
					}),
				}),
			},
		}),
	};
	runInContext(
		`const AUDIT_DB = "audit"; ${SCRIPT}`,
		createContext({ db, require, print: (line: string) => printed.push(line) })
	);
	return JSON.parse(printed[0]);
}

function runVerifier(events: ChainedAuditEvent[]) {
	const verifier = new ChainVerifier({
		start: null,
		anchors: [],
		expiredBefore: new Date(0),
	});
	for (const event of events) {
		if (!verifier.check(event)) {
			break;
		}
	}
	return verifier.finish();
}

const changed = (sequence: number, change: object) => (e: ChainedAuditEvent) =>
	e.chainSequence === sequence ? { ...e, ...change } : e;

/** Name, chain, and the fault both verifiers must report. */
const CASES: [string, ChainedAuditEvent[], string | null][] = [
	["valid", chainOf(6), null],
	// Events stored before 2026-10-31 hold correlationId: null.
	["legacy null correlationId", chainOf(6, { legacy: true }), null],
	["expired head", chainOf(6).slice(2), null],
	[
		"missing event",
		chainOf(6).filter((e) => e.chainSequence !== 3),
		"chainSequence 3 missing (next is 4)",
	],
	[
		"broken link",
		chainOf(4).map(changed(3, { previousHash: "x" })),
		"chainSequence 3: previousHash is not the dataHash of 2",
	],
	[
		"changed payload",
		chainOf(4).map(changed(2, { payload: { price: 1 } })),
		"chainSequence 2: dataHash does not match the stored content",
	],
];

describe("tests/backup/audit-chain.js", () => {
	it.each(CASES)("judges %s like ChainVerifier", (_name, events, broken) => {
		const script = runScript(events);
		const verifier = runVerifier(events);

		expect(verifier.broken).toBe(broken);
		expect(script.broken).toBe(broken);
		expect(script.count).toBe(verifier.count);
	});
});
