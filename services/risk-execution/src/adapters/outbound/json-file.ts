import { randomUUID } from "node:crypto";
import {
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import type { StatePort } from "../../domain/ports";

const LOCK_REFRESH_MS = 10_000;
const LOCK_LEASE_MS = 30_000;

/**
 * Takes the exclusive writer lock of the state directory: `.lock` (O_EXCL) holds `host:pid:starttime` (field 22 of `/proc/self/stat`, empty off Linux), and its mtime is refreshed as a lease.
 * Throws while another owner holds it: same host, a live PID with the same start time (off Linux: a live other PID); another host (pod), a lease younger than 30 s.
 * A lock of a dead process, of the previous format `host:pid` (Linux), of a PID reused by another process (container restart: same hostname, PIDs start over), an expired lease
 * or an unreadable content is taken over; so is our own owner.
 * shortcut: the takeover (rm then create) is not atomic, two starts racing on a stale lock can both win; ReadWriteOncePod is the other guard.
 */
export async function acquireStateLock(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, ".lock");
	const start = (await startTime("self")) ?? "";
	const owner = `${hostname()}:${process.pid}:${start}`;
	for (let attempt = 0; ; attempt++) {
		try {
			await writeFile(path, owner, { flag: "wx" });
			setInterval(() => {
				const now = new Date();
				// biome-ignore lint/plugin: a missed refresh only ages the lease; the next tick retries
				utimes(path, now, now).catch(() => undefined);
			}, LOCK_REFRESH_MS).unref();
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) {
				throw error;
			}
		}
		const held = await readFile(path, "utf8");
		if (await isHeld(path, held, owner, start)) {
			throw new Error(`state directory ${dir} is locked by ${held}`);
		}
		await rm(path, { force: true });
	}
}

async function isHeld(
	path: string,
	held: string,
	owner: string,
	start: string
): Promise<boolean> {
	if (held === owner) {
		return false;
	}
	const match = /^([^:]+):([1-9]\d*)(?::(\d*))?$/.exec(held);
	if (!match) {
		return false;
	}
	if (match[1] === hostname()) {
		const pid = Number(match[2]);
		// a lock without start time (previous format) proves nothing on Linux: its live PID may be reused
		return start === ""
			? isAlive(pid)
			: match[3] !== undefined && (await startTime(pid)) === match[3];
	}
	return Date.now() - (await stat(path)).mtimeMs < LOCK_LEASE_MS;
}

/** Start time of a process in clock ticks since boot (field 22 of `/proc/<pid>/stat`); undefined when it does not exist or off Linux. */
async function startTime(pid: number | "self"): Promise<string | undefined> {
	try {
		const text = await readFile(`/proc/${pid}/stat`, "utf8");
		// the command name (field 2) may hold spaces: count fields after its closing parenthesis
		return text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") {
			return false;
		}
		if (code === "EPERM") {
			return true;
		}
		throw error;
	}
}

/** One JSON document on a PVC, replaced atomically and durably (tmp file fsynced, rename, directory fsynced). */
export class JsonFile<Doc> implements StatePort<Doc> {
	/** Text of the last durable write of this process; unset while a write is in flight or after it failed. */
	private _written?: string;

	constructor(private readonly _path: string) {}

	async load(): Promise<Doc | null> {
		await this._removeOrphans();
		let text: string;
		try {
			text = await readFile(this._path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return null;
			}
			throw error;
		}
		return JSON.parse(text) as Doc;
	}

	async save(state: Doc): Promise<void> {
		const text = JSON.stringify(state);
		if (text === this._written) {
			return;
		}
		this._written = undefined;
		await mkdir(dirname(this._path), { recursive: true });
		const tmp = `${this._path}.tmp-${randomUUID()}`;
		const file = await open(tmp, "w");
		try {
			await file.writeFile(text);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(tmp, this._path);
		await this._syncDirectory();
		this._written = text;
	}

	/** Removes the temporary files left by a save that never reached its rename. */
	private async _removeOrphans(): Promise<void> {
		const dir = dirname(this._path);
		let names: string[];
		try {
			names = await readdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return;
			}
			throw error;
		}
		for (const name of names) {
			if (name.startsWith(`${basename(this._path)}.tmp-`)) {
				await rm(join(dir, name), { force: true });
			}
		}
	}

	/** Makes the rename durable; platforms that refuse to open or sync a directory (Windows) are skipped. */
	private async _syncDirectory(): Promise<void> {
		try {
			const dir = await open(dirname(this._path), "r");
			try {
				await dir.sync();
			} finally {
				await dir.close();
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EISDIR" && code !== "EPERM") {
				throw error;
			}
		}
	}
}
