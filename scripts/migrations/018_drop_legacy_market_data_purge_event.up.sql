-- Migration: drop_legacy_market_data_purge_event
-- Up: drops the purge EVENT the first version of 003 created (ADR-0051: no purge in a migration);
-- replaces the `down 1` the 003 comment prescribes, which undoes the newest migration instead.

DROP EVENT IF EXISTS purge_old_market_data;
