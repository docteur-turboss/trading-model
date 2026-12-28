-- Rights of the MySQL users `audit-logger` and `scraper` (ADR-0027). `audit-logger` appends to its trail, never deletes
-- (the retention job purges expired rows). Run by the compose `audit-db-user`; same grants as
-- the K8s Job `db-migrate-user` (deploy/helm/trading-model/templates/migrations.yaml).
GRANT SELECT, INSERT ON financial_scraper.audit_events TO 'audit-logger'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.audit_chain_state TO 'audit-logger'@'%';

-- `scraper` owns the other tables only: it can neither read nor rewrite the trail. The mysql image
-- gave it ALL on the database, with the `_` escaped: the REVOKE must name it the same way.
GRANT SELECT, INSERT, UPDATE ON financial_scraper.market_candles TO 'scraper'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.market_tickers TO 'scraper'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.market_order_books TO 'scraper'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.market_trade_bars TO 'scraper'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.signals TO 'scraper'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.signal_documents TO 'scraper'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.source_quarantine TO 'scraper'@'%';
REVOKE IF EXISTS ALL PRIVILEGES ON `financial\_scraper`.* FROM 'scraper'@'%';
