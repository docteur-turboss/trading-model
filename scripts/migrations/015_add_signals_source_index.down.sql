-- Migration: add_signals_source_index
-- Down: Remove the index; the freshness read goes back to scanning `signals`.

ALTER TABLE `signals` DROP INDEX `idx_signals_source_ingested`, ALGORITHM=INPLACE, LOCK=NONE;
