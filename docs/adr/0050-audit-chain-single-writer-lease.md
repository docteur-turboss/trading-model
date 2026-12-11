# ADR-0050: One Writer at a Time on the Audit Chain Head (MySQL Named Lock)

**Status:** Accepted
**Date:** 2026-11 (amended 2026-12: MySQL named lock, batched writes)
**Related:** [ADR-0027](./0027-audit-chain-verification-and-anchoring.md) (chain, verifier and anchors), ADR-0052 (deleted, folded in here)
**Verified by:** `services/audit-logger/tests/unit/persistence/audit-repository.spec.ts`, `services/audit-logger/tests/db/audit-contention.db.spec.ts`

## Context

Every audit write extends one hash chain (`chain_sequence`, primary key of `audit_events`). audit-logger runs 2 to 5 replicas (HPA). Replicas racing for the next sequence collide and retry; under a burst, events were lost after the retries ran out (issue #496).

## Decision

1. **A MySQL named lock serialises the replicas.** Before writing a batch, a replica takes `GET_LOCK('audit_chain_head', 30)` on its connection, reads the head, chains the batch in memory, inserts it in one multi-row `INSERT`, then `RELEASE_LOCK`. The lock belongs to the connection: a replica that dies releases it at once. A replica that does not get it within 30 s rejects that batch (the events return to the bus, then the DLQ).
2. **Writes are batched.** Up to 100 queued events per lock hold (queue capped at 1000). A `message_id` already stored, or repeated in the batch, is counted `duplicate` and not chained again.
3. **No collision path.** The primary key on `chain_sequence` stays as the last guard: a write that breaks it fails rather than forks the chain.
4. **Chain, verifier, `chain-cli` and S3 anchors are unchanged** by the lock: same hashes, same sequences.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Long-lived leader with forwarding | Needs an inter-replica channel and failover; same guarantee |
| Partitioned chains with a Merkle root of heads | Throughput grows with replicas, but verifier, `chain-cli` and anchors to rewrite |
| Lease row with expiry and retries on duplicate key | More code than a named lock, and a dead holder blocks the others until expiry |

## Consequences

- No event lost to contention: 2 and 5 writers store every event with an intact chain (`audit-contention.db.spec.ts`).
- Throughput is bounded by one batch at a time, whatever the replica count. Partitioned chains are the next step if volume ever exceeds it (new ADR).
- The lock lives in the MySQL primary: a failover drops it with the connections, and the writers take it again on the new primary.
