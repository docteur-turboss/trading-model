-- Migration: drop_market_trades
-- Up: release N-1 (v3.6.0) no longer reads, purges or dumps the table (issues #2693, #3440), ADR-0040 contract step

DROP TABLE IF EXISTS `market_trades`;
