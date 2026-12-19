import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "@jest/globals";
import { type Connection, createConnection } from "mysql2/promise";

/**
 * scripts/retention-mysql.sh (ADR-0051) against a real MySQL. The script runs
 * inside the Testcontainers container (it has the `mysql` client and bash), on
 * the test database: the purged tables are replaced by ones holding only the
 * columns the job reads (the other specs create their own schema).
 */
const SCRIPT = readFileSync(
	join(__dirname, "../../../../scripts/retention-mysql.sh")
);
const uri = new URL(process.env.TEST_MYSQL_URI as string);
const SCHEMA = uri.pathname.slice(1);
const TABLES = [
	["market_candles", "timestamp"],
	["market_tickers", "timestamp"],
	["market_order_books", "timestamp"],
	["market_trade_bars", "timestamp"],
	["signals", "observed_at"],
] as const;
// Fixed 90-day purge (ADR-0084), outside TABLES: its age does not follow RETENTION_DAYS.
const DOCUMENTS = ["signal_documents", "first_seen_at"] as const;
// Expiry date written by audit-logger (AUDIT_RETENTION_DAYS): purged once past.
const AUDIT = ["audit_events", "expires_at"] as const;

const ALL = [...TABLES, DOCUMENTS, AUDIT];
const COLUMN_OF: Record<string, string> = Object.fromEntries(ALL);

let db: Connection;
let container: string;

function containerOfPort(port: string): string {
	const lines = execFileSync("docker", ["ps", "--format", "{{.ID}} {{.Ports}}"])
		.toString()
		.split("\n");
	const line = lines.find((l) => l.includes(`:${port}->`));
	if (!line) {
		throw new Error(`no container publishes port ${port}`);
	}
	return line.split(" ")[0];
}

/** Runs the script; returns its exit code and output. */
function retention(env: Record<string, string> = {}): {
	code: number;
	output: string;
} {
	const args = ["exec", "-i"];
	const vars = {
		MYSQL_HOST: "127.0.0.1",
		MYSQL_USER: decodeURIComponent(uri.username),
		MYSQL_PWD: decodeURIComponent(uri.password),
		MYSQL_DATABASE: SCHEMA,
		RETENTION_PAUSE_SECONDS: "0",
		...env,
	};
	for (const [k, v] of Object.entries(vars)) {
		args.push("-e", `${k}=${v}`);
	}
	args.push(container, "bash", "-s");
	try {
		const output = execFileSync("docker", args, {
			input: SCRIPT,
			stdio: ["pipe", "pipe", "pipe"],
		}).toString();
		return { code: 0, output };
	} catch (err) {
		const e = err as { status: number; stdout: Buffer; stderr: Buffer };
		return { code: e.status, output: `${e.stdout}${e.stderr}` };
	}
}

async function insertAged(table: string, ...agesInDays: number[]) {
	for (const age of agesInDays) {
		await db.query(
			`INSERT INTO \`${table}\` (\`${COLUMN_OF[table]}\`) VALUES (UTC_TIMESTAMP(3) - INTERVAL ? DAY)`,
			[age]
		);
	}
}

async function count(table: string): Promise<number> {
	const [rows] = await db.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
	return (rows as { n: number }[])[0].n;
}

beforeAll(async () => {
	container = containerOfPort(uri.port);
	db = await createConnection({
		uri: process.env.TEST_MYSQL_URI,
		allowPublicKeyRetrieval: true,
	});
	await db.query("SET FOREIGN_KEY_CHECKS = 0");
	for (const [table, column] of ALL) {
		await db.query(`DROP TABLE IF EXISTS \`${table}\``);
		await db.query(
			`CREATE TABLE \`${table}\` (${table === AUDIT[0] ? "chain_sequence" : "id"} INT AUTO_INCREMENT PRIMARY KEY, \`${column}\` DATETIME(3) NOT NULL, INDEX idx_t (\`${column}\`))`
		);
	}
});

beforeEach(async () => {
	for (const [table] of ALL) {
		await db.query(`TRUNCATE \`${table}\``);
	}
});

afterAll(async () => {
	for (const [table] of ALL) {
		await db.query(`DROP TABLE IF EXISTS \`${table}\``);
	}
	await db.end();
});

describe("scripts/retention-mysql.sh — real MySQL", () => {
	it("should delete only rows older than the retention period, across several batches", async () => {
		for (const [table] of TABLES) {
			await insertAged(table, 2000, 2001, 2002, 2003, 2004, 1826, 1);
		}

		const { code, output } = retention({ RETENTION_BATCH_SIZE: "2" });

		expect(code).toBe(0);
		expect(output).toContain("market_candles: 5 rows");
		for (const [table] of TABLES) {
			expect(await count(table)).toBe(2);
		}
	});

	it("should purge signals, order books and signal_documents (90 days) on their own days, market data on RETENTION_DAYS, audit events once expired", async () => {
		await insertAged(DOCUMENTS[0], 100, 60);
		await insertAged(AUDIT[0], 1, -1);
		await insertAged("market_candles", 60);
		await insertAged("signals", 60);
		await insertAged("market_order_books", 60);

		retention({
			RETENTION_DAYS: "100",
			RETENTION_SIGNALS_DAYS: "30",
			RETENTION_ORDER_BOOKS_DAYS: "30",
		});

		expect(await count("market_candles")).toBe(1);
		expect(await count("signals")).toBe(0);
		expect(await count("market_order_books")).toBe(0);
		expect(await count(DOCUMENTS[0])).toBe(1);
		expect(await count(AUDIT[0])).toBe(1);
	});

	it("should purge audit events only as a continuous chain prefix", async () => {
		// Sequence 3 is unexpired: expired sequence 4 must stay, or the chain would have a gap.
		await insertAged(AUDIT[0], 1, 1, -1, 1);

		retention({ RETENTION_BATCH_SIZE: "1" });

		const [rows] = await db.query(
			"SELECT chain_sequence AS s FROM audit_events ORDER BY 1"
		);
		expect((rows as { s: number }[]).map((r) => r.s)).toEqual([3, 4]);
	});

	it("should publish metrics, keep purging the other tables and the last success time, and exit 1 when a table fails", async () => {
		const file = "/tmp/retention-spec.prom";
		const metrics = () =>
			execFileSync("docker", ["exec", container, "cat", file]).toString();
		await insertAged("market_candles", 3000);
		retention({ METRICS_FILE: file });
		const first = metrics();
		expect(first).toContain(
			'retention_last_run_rows_deleted{table="market_candles"} 1'
		);
		expect(first).toContain("retention_last_status 1");
		const success = /retention_last_success_timestamp (\d+)/.exec(first)?.[1];

		await insertAged("signals", 3000);
		await db.query("RENAME TABLE market_tickers TO market_tickers_off");
		try {
			const { code, output } = retention({ METRICS_FILE: file });
			expect(code).toBe(1);
			expect(output).toContain("ERROR market_tickers");
			expect(await count("signals")).toBe(0);
		} finally {
			await db.query("RENAME TABLE market_tickers_off TO market_tickers");
		}

		expect(metrics()).toContain("retention_last_status 0");
		expect(metrics()).toContain(`retention_last_success_timestamp ${success}`);
	});

	it("should refuse an invalid duration before any delete", async () => {
		await insertAged("market_candles", 3000);

		const { code, output } = retention({ RETENTION_DAYS: "0" });

		expect(code).toBe(1);
		expect(output).toContain("RETENTION_DAYS must be >= 1");
		expect(await count("market_candles")).toBe(1);
	});
});
