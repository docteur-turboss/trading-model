-- Migration: add_source_quarantine
-- Down: drops the ban deadlines; the next start opens every source.

DROP TABLE IF EXISTS `source_quarantine`;
