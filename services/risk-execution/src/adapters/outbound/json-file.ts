import { randomUUID } from "node:crypto";
import {
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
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
 * Takes the exclusive writer lock of the state directory: `.lock` (O_EXCL) holds `host:pid:pidns` (PID namespace inode, empty off Linux), and its mtime is refreshed as a lease.
 * Throws while another owner holds it: same host and PID namespace, a live other PID; another host (pod), a lease younger than 30 s.
 * A lock of a dead process, an expired lease or an unreadable content is taken over; so is a lock of this host from another PID namespace
 * (previous container of the same pod or compose container: a restart keeps the hostname but not the PIDs) and our own owner.
 * shortcut: the takeover (rm then create) is not atomic, two starts racing on a stale lock can both win; ReadWriteOncePod is the other guard.
 */
export async function acquireStateLock(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, ".lock");
	const ns = await pidNamespace();
	const owner = `${hostname()}:${process.pid}:${ns}`;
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
		if (await isHeld(path, held, owner, ns)) {
			throw new Error(`state directory ${dir} is locked by ${held}`);
		}
		await rm(path, { force: true });
	}
}

async function isHeld(
	path: string,
	held: string,
	owner: string,
	ns: string
): Promise<boolean> {
	if (held === owner) {
		return false;
	}
	const match = /^([^:]+):([1-9]\d*)(?::(\d*))?$/.exec(held);
	if (!match) {
		return false;
	}
	if (match[1] === hostname()) {
		return (match[3] ?? "") === ns && isAlive(Number(match[2]));
	}
	return Date.now() - (await stat(path)).mtimeMs < LOCK_LEASE_MS;
}

async function pidNamespace(): Promise<string> {
	try {
		return /\d+/.exec(await readlink("/proc/self/ns/pid"))?.[0] ?? "";
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return "";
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
