-- Migration: add_source_quarantine
-- Up: open ban deadlines of the external sources of financial-scraper, one JSON
-- object (source -> epoch ms) per table of quarantines; read back at start, so a
-- ban outlives a restart. Expand only.

CREATE TABLE IF NOT EXISTS `source_quarantine` (
    `scope`    VARCHAR(64) NOT NULL,
    `deadlines` TEXT       NOT NULL,
    PRIMARY KEY (`scope`)
) ENGINE = InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
