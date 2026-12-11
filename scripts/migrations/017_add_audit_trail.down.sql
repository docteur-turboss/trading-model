-- Migration: add_audit_trail
-- Down: drops the audit trail; its anchors stay in S3 and a later up starts a new chain.

DROP TABLE IF EXISTS `audit_chain_state`;
DROP TABLE IF EXISTS `audit_events`;
