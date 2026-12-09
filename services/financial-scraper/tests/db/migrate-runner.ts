import { execFile, execFileSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const MIGRATE_SCRIPT = join(__dirname, "../../../../scripts/migrate.mjs");

/**
 * Laid out like the K8s migration jobs (migrate.mjs next to `migrations/`, in a
 * directory of its own), with this workspace's mysql2: scripts/ has no
 * node_modules under the isolated linker. DB_* come from db-env.setup.
 * Without a source directory, `migrations/` starts empty.
 */
export function createMigrateRunner(sourceMigrationsDir?: string) {
	const dir = mkdtempSync(join(tmpdir(), "migrate-run-"));
	const migrationsDir = join(dir, "migrations");
	copyFileSync(MIGRATE_SCRIPT, join(dir, "migrate.mjs"));
	if (sourceMigrationsDir) {
		cpSync(sourceMigrationsDir, migrationsDir, { recursive: true });
	} else {
		mkdirSync(migrationsDir);
	}
	mkdirSync(join(dir, "node_modules"));
	// Real path: bun's workspace links are relative and break once re-linked elsewhere.
	symlinkSync(
		realpathSync(dirname(require.resolve("mysql2/package.json"))),
		join(dir, "node_modules/mysql2"),
		"junction"
	);
	const argv = (args: string[]) => [join(dir, "migrate.mjs"), ...args];
	return {
		/** Directory of `migrations/`: tests may add or edit files there. */
		migrationsDir,
		/** Throws on a non-zero exit. */
		run: (...args: string[]) => {
			execFileSync(process.execPath, argv(args), {
				env: process.env,
				stdio: "pipe",
			});
		},
		/** Exit code and output (stdout + stderr). */
		runAsync: (...args: string[]) =>
			promisify(execFile)(process.execPath, argv(args), {
				env: process.env,
			}).then(
				({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
				(err: { code?: number; stdout?: string; stderr?: string }) => ({
					code: err.code ?? 1,
					output: `${err.stdout ?? ""}${err.stderr ?? ""}`,
				})
			),
		cleanup: () => {
			unlinkSync(join(dir, "node_modules/mysql2"));
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
