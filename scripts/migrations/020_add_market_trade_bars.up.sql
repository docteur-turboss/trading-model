-- Migration: add_market_trade_bars
-- Up: Per-minute aggregates of the Binance aggregate trades, input group `trades` of the trainer (ADR-0099, issue #4204)

-- One row per symbol and closed minute (`timestamp` = minute open time),
-- computed from `/api/v3/aggTrades`: individual trades are not kept. Taker
-- buys are the trades whose buyer is not the maker. Collecting a minute again
-- overwrites the same row (primary key). Purged by the db-retention job
-- (ADR-0051) on `timestamp`, like the other market data tables.
CREATE TABLE IF NOT EXISTS `market_trade_bars` (
    `symbol`             VARCHAR(32) NOT NULL,
    `market`             VARCHAR(16) NOT NULL,
    `source`             VARCHAR(32) NOT NULL,
    `timestamp`          DATETIME(3) NOT NULL,
    `trade_count`        INT UNSIGNED NOT NULL,
    `volume`             DECIMAL(30,10) NOT NULL,
    `buy_volume`         DECIMAL(30,10) NOT NULL,
    `max_trade_quantity` DECIMAL(30,10) NOT NULL,
    PRIMARY KEY (`symbol`, `market`, `source`, `timestamp`),
    INDEX `idx_trade_bars_timestamp` (`timestamp` ASC)
) ENGINE = InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
