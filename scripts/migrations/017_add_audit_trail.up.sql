-- Migration: add_audit_trail
-- Up: audit trail of audit-logger (ADR-0027), expand only. A new hash chain: the
-- MongoDB events of earlier releases are not copied (runbook-audit-chain-broken).
-- Expired rows (expires_at, set from AUDIT_RETENTION_DAYS) are purged by
-- scripts/retention-mysql.sh (ADR-0051): audit-logger itself has no DELETE.

CREATE TABLE IF NOT EXISTS `audit_events` (
    `chain_sequence` BIGINT UNSIGNED NOT NULL,
    `received_at`    DATETIME(3)  NOT NULL,
    `expires_at`     DATETIME(3)  NOT NULL,
    `data_hash`      CHAR(64)     NOT NULL,
    `previous_hash`  VARCHAR(64)  NOT NULL,
    `topic`          VARCHAR(255) NOT NULL,
    `event_type`     VARCHAR(255) NOT NULL,
    `publisher`      VARCHAR(255) NOT NULL,
    `instance_id`    VARCHAR(255) NOT NULL,
    `message_id`     VARCHAR(255) NOT NULL,
    `correlation_id` VARCHAR(255) NULL,
    `payload`        LONGTEXT     NULL COMMENT 'JSON text as hashed; NULL: no payload',
    PRIMARY KEY (`chain_sequence`),
    UNIQUE KEY `uq_audit_events_message_id` (`message_id`),
    KEY `idx_audit_events_topic` (`topic`, `chain_sequence`),
    KEY `idx_audit_events_publisher` (`publisher`, `chain_sequence`),
    KEY `idx_audit_events_correlation` (`correlation_id`, `chain_sequence`),
    KEY `idx_audit_events_received` (`received_at`),
    KEY `idx_audit_events_expires` (`expires_at`)
) ENGINE = InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `audit_chain_state` (
    `id`                TINYINT UNSIGNED NOT NULL,
    `verified_sequence` BIGINT UNSIGNED  NULL,
    `verified_hash`     CHAR(64)         NULL,
    `anchored_sequence` BIGINT UNSIGNED  NULL,
    `anchored_hash`     CHAR(64)         NULL,
    PRIMARY KEY (`id`)
) ENGINE = InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
