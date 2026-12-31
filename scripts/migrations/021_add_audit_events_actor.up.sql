-- Migration: add_audit_events_actor
-- Up: indexed view of payload.actor (human actions, GET /v1/events?actor=), expand only.
-- Virtual column: nothing stored, the hashed payload and the chain are untouched (ADR-0027).

ALTER TABLE `audit_events`
    ADD COLUMN `actor` VARCHAR(64) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(`payload`, '$.actor'))) VIRTUAL,
    ADD KEY `idx_audit_events_actor` (`actor`, `chain_sequence`);
