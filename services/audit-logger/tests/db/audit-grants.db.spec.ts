import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { createPool, type Pool } from "mysql2/promise";
import { dbEnv } from "./fixtures";

const SCRIPTS = join(__dirname, "../../../../scripts");
const GRANTS = readFileSync(join(SCRIPTS, "audit-grants.sql"), "utf8");
const AUDIT_SCHEMA = readFileSync(
	join(SCRIPTS, "migrations/017_add_audit_trail.up.sql"),
	"utf8"
);
const SCRAPER_TABLES = [
	"market_candles",
	"market_tickers",
	"market_order_books",
	"market_trade_bars",
	"signals",
	"signal_documents",
	"source_quarantine",
];

function poolAs(user: string): Pool {
	const env = dbEnv();
	return createPool({
		host: env.DB_HOST,
		port: Number(env.DB_PORT),
		user,
		password: "test-pw",
		database: "financial_scraper",
		allowPublicKeyRetrieval: true,
	});
}

describe("MySQL users audit-logger and scraper (compose, scripts/audit-grants.sql)", () => {
	const root = createPool({
		uri: process.env.TEST_MYSQL_ROOT_URI,
		allowPublicKeyRetrieval: true,
		multipleStatements: true,
		connectionLimit: 1,
	});
	const asAuditUser = poolAs("audit-logger");
	const asScraper = poolAs("scraper");

	beforeAll(async () => {
		// The real database name: the `_` escaped in the image's grant is what the REVOKE must match.
		await root.query(
			"DROP DATABASE IF EXISTS financial_scraper; CREATE DATABASE financial_scraper; USE financial_scraper"
		);
		await root.query(AUDIT_SCHEMA);
		for (const table of SCRAPER_TABLES) {
			await root.query(`CREATE TABLE ${table} (id INT PRIMARY KEY)`);
		}
		for (const user of ["audit-logger", "scraper"]) {
			await root.query(
				`DROP USER IF EXISTS '${user}'@'%'; CREATE USER '${user}'@'%' IDENTIFIED BY 'test-pw'`
			);
		}
		// As docker-entrypoint.sh of the mysql image does for MYSQL_USER.
		await root.query("GRANT ALL ON `financial\\_scraper`.* TO 'scraper'@'%'");
		await root.query(GRANTS);
	});
	afterAll(() => Promise.all([asAuditUser.end(), asScraper.end(), root.end()]));

	it("lets audit-logger append to the trail, not rewrite it or touch the scraper tables", async () => {
		await expect(
			asAuditUser.query("SELECT 1 FROM audit_events LIMIT 1")
		).resolves.toBeDefined();
		for (const sql of [
			"DELETE FROM audit_events",
			"INSERT INTO signals VALUES (1)",
			"SELECT 1 FROM signals",
		]) {
			await expect(asAuditUser.query(sql)).rejects.toThrow(/denied/);
		}
	});

	it("lets scraper write its tables, not read or write the trail", async () => {
		for (const table of SCRAPER_TABLES) {
			await expect(
				asScraper.query(
					`INSERT INTO ${table} VALUES (1) ON DUPLICATE KEY UPDATE id = id`
				)
			).resolves.toBeDefined();
		}
		for (const sql of [
			"SELECT 1 FROM audit_events",
			"UPDATE audit_events SET data_hash = ''",
			"DELETE FROM audit_events",
			"UPDATE audit_chain_state SET verified_sequence = 0",
			"DROP TABLE audit_events",
		]) {
			await expect(asScraper.query(sql)).rejects.toThrow(/denied/);
		}
	});
});
