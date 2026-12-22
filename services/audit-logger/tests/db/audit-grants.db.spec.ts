import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "@jest/globals";
import { createPool } from "mysql2/promise";
import { auditDb, dbEnv } from "./fixtures";

const GRANTS = readFileSync(
	join(__dirname, "../../../../scripts/audit-grants.sql"),
	"utf8"
);

describe("MySQL user audit-logger (compose, scripts/audit-grants.sql)", () => {
	auditDb();
	const root = createPool({
		uri: process.env.TEST_MYSQL_ROOT_URI,
		allowPublicKeyRetrieval: true,
		multipleStatements: true,
	});
	const env = dbEnv();
	const asAuditUser = createPool({
		host: env.DB_HOST,
		port: Number(env.DB_PORT),
		user: "audit-logger",
		password: "audit-pw",
		database: env.DB_NAME,
		allowPublicKeyRetrieval: true,
	});
	afterAll(() => Promise.all([asAuditUser.end(), root.end()]));

	it("appends to the trail but cannot rewrite it or touch the scraper tables", async () => {
		await root.query("DROP USER IF EXISTS 'audit-logger'@'%'");
		await root.query("CREATE USER 'audit-logger'@'%' IDENTIFIED BY 'audit-pw'");
		await root.query("CREATE TABLE IF NOT EXISTS scraper_only (id INT)");
		await root.query(
			GRANTS.replace(/^--.*$/gm, "").replaceAll(
				"financial_scraper.",
				`${env.DB_NAME}.`
			)
		);

		await expect(
			asAuditUser.query("SELECT 1 FROM audit_events LIMIT 1")
		).resolves.toBeDefined();
		await expect(asAuditUser.query("DELETE FROM audit_events")).rejects.toThrow(
			/denied/
		);
		await expect(
			asAuditUser.query("INSERT INTO scraper_only VALUES (1)")
		).rejects.toThrow(/denied/);
		await expect(
			asAuditUser.query("SELECT 1 FROM scraper_only")
		).rejects.toThrow(/denied/);
	});
});
