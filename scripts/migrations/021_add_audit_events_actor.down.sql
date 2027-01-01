-- Migration: add_audit_events_actor
-- Down: drop the derived column and its index; no data is lost.

ALTER TABLE `audit_events`
    DROP KEY `idx_audit_events_actor`,
    DROP COLUMN `actor`;
