import { randomUUID } from "node:crypto";
import {
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { StatePort } from "../../domain/ports";

/**
 * Takes the exclusive writer lock of the state directory (`.lock`, created with O_EXCL, holds the PID).
 * Throws when a live process holds it; a lock left by a dead process is taken over.
 * shortcut: PID liveness is per PID namespace, so a pod on another node relies on the ReadWriteOncePod volume.
 */
export async function acquireStateLock(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, ".lock");
	for (let attempt = 0; ; attempt++) {
		try {
			await writeFile(path, String(process.pid), { flag: "wx" });
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) {
				throw error;
			}
		}
		const pid = Number.parseInt(await readFile(path, "utf8"), 10);
		if (pid !== process.pid && isAlive(pid)) {
			throw new Error(
				`state directory ${dir} is locked by live process ${pid}`
			);
		}
		await rm(path, { force: true });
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
