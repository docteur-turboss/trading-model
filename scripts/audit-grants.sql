-- Rights of the MySQL user `audit-logger` (ADR-0027): it appends to its trail, never deletes
-- (the retention job purges expired rows). Run by the compose `audit-db-user`; same grants as
-- the K8s Job `db-migrate-user` (deploy/helm/trading-model/templates/migrations.yaml).
GRANT SELECT, INSERT ON financial_scraper.audit_events TO 'audit-logger'@'%';
GRANT SELECT, INSERT, UPDATE ON financial_scraper.audit_chain_state TO 'audit-logger'@'%';
