import { createPool, type Pool } from "mysql2/promise";
import { createDbConfigFromEnv } from "./mysql-env";

/** One connection, apart from the query pool: a saturated query pool must not make a pod unready. */
export function createPingPool(timeoutMs: number): Pool {
	return createPool({
		...createDbConfigFromEnv(),
		connectionLimit: 1,
		connectTimeout: timeoutMs,
	});
}

/** Runs `SELECT 1` on the ping pool; rejects when MySQL does not answer within `timeoutMs`. */
export async function pingDatabase(
	pingPool: Pool,
	timeoutMs: number
): Promise<void> {
	const connection = await pingPool.getConnection();
	try {
		await connection.query({ sql: "SELECT 1", timeout: timeoutMs });
	} catch (error) {
		// A timed-out query still occupies the connection: drop it, the next ping reconnects.
		connection.destroy();
		throw error;
	}
	connection.release();
}
