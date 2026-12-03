-- Migration: add_signals_source_index
-- Up: the collector start reads the freshness of each source from `signals`

-- Expand only: one covering index, built in place without blocking the collector inserts.
ALTER TABLE `signals` ADD INDEX `idx_signals_source_ingested` (`source_id`, `ingested_at`, `observed_at`), ALGORITHM=INPLACE, LOCK=NONE;
