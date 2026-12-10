# Database

The project uses two database engines: MySQL (**Financial Scraper**) and MongoDB (**Audit Logger**).

---

## MySQL — Financial Scraper

Database `financial_scraper` (`DB_NAME`).
Tables, columns and keys: [databases.md](../architecture/databases.md#mysql--financial-scraper) and [table-schemas.md](../reference/table-schemas.md).

Connection variables (`DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_HOST`, `DB_PORT`): [ENV.md](ENV.md); compose fills them from `.env` (`MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`).

The schema is applied by the compose `migrate` service (`scripts/migrate.mjs up`) once `mysql` is healthy; `financial-scraper` waits for it.

---

## MongoDB

MongoDB 7 serves `audit-logger` (database `audit-logger`), authenticated (ADR-0067). Replica sets, users and connection settings: [databases.md](../architecture/databases.md#mongodb--audit).

---

## Schema management (migrations)

### MySQL

The schema is managed via SQL migrations in `scripts/migrations/`. To create a new migration:

```bash
bun scripts/migrate.mjs create <migration_name>
```

Then edit the generated `.up.sql` / `.down.sql` files and run:

```bash
bun scripts/migrate.mjs up
```

In Docker, the `migrate` service applies them on `docker compose up -d`.
Locking, resumable steps, checksums and expand/contract (release N only adds, never drops or renames what N-1 reads): [ADR-0040](../adr/0040-locked-resumable-migrations-and-expand-contract.md); never edit an applied migration, add a new one. A statement preceded by the comment line `-- repeat until no row changes` runs again, one transaction each, until it changes no row (batched data moves, issue #2377). Stored programs (`DELIMITER`) are not supported.

### MongoDB

MongoDB uses schema-on-read: no migration scripts.

---

## Reset

⚠️ **Permanent data loss**

```bash
docker compose down -v
```

Removes containers **and** all named volumes (`mongo-data`, `mysql-data`, `risk-execution-data`, `spire-server-data`, `spire-agent-data`, `spire-agent-sockets`, ...). On next `docker compose up -d`, the schema is recreated by the `migrate` service.

MySQL is pinned to 8.4 LTS (same as K8s). A `mysql-data` volume started on the 26.10 innovation image does not start on 8.4: MySQL has no downgrade. Recreate it with `docker compose down -v`.
