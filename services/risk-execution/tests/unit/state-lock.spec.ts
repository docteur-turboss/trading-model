import { readFileSync, readlinkSync } from "node:fs";
import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { acquireStateLock } from "../../src/adapters/outbound/json-file";

const linux = process.platform === "linux";
const startOf = (pid: number | "self"): string => {
	if (!linux) {
		return "";
	}
	const text = readFileSync(`/proc/${pid}/stat`, "utf8");
	return text.slice(text.lastIndexOf(")") + 2).split(" ")[19];
};
const self = startOf("self");
const parent = startOf(process.ppid);

async function lockWith(content: string, ageMs = 0): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "risk-lock-"));
	const path = join(dir, ".lock");
	await writeFile(path, content);
	const when = new Date(Date.now() - ageMs);
	await utimes(path, when, when);
	return dir;
}

describe("acquireStateLock", () => {
	it.each([
		[
			"a live process of this host",
			`${hostname()}:${process.ppid}:${parent}`,
			0,
		],
		["a pod with a fresh lease", "other-pod:1", 1000],
	])("refuses a lock held by %s", async (_name, content, age) => {
		await expect(
			acquireStateLock(await lockWith(content, age))
		).rejects.toThrow(/is locked by/);
	});

	it.each([
		["a dead process", `${hostname()}:2147483646:${parent}`, 0],
		["a lock of the previous format", `${hostname()}:2147483646`, 0],
		// a restarted container: the old PID now belongs to another live process; a pid namespace inode is the same after a restart, a start time is not
		...(linux
			? [
					[
						"a live PID reused by another process",
						`${hostname()}:${process.ppid}:${/\d+/.exec(readlinkSync("/proc/self/ns/pid"))?.[0]}`,
						0,
					] as const,
				]
			: []),
		["an expired lease", "other-pod:1", 60_000],
		["our own owner", `${hostname()}:${process.pid}:${self}`, 0],
		["an empty file", "", 0],
		["a non-numeric pid", `${hostname()}:abc`, 0],
		["a null pid", `${hostname()}:0`, 0],
	])("takes over the lock of %s", async (_name, content, age) => {
		const dir = await lockWith(content, age);
		await acquireStateLock(dir);
		expect(await readFile(join(dir, ".lock"), "utf8")).toBe(
			`${hostname()}:${process.pid}:${self}`
		);
	});
});
