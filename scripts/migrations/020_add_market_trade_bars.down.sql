-- Migration: add_market_trade_bars
-- Down: Drop the per-minute trade aggregates. Their history is lost: the
-- collector only computes the last closed minutes. Dump the table first:
-- mysqldump <database> market_trade_bars

DROP TABLE IF EXISTS `market_trade_bars`;
