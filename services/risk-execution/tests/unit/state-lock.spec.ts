import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { acquireStateLock } from "../../src/adapters/outbound/json-file";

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
		["a live process of this host", `${hostname()}:${process.ppid}`, 0],
		["a pod with a fresh lease", "other-pod:1", 1000],
	])("refuses a lock held by %s", async (_name, content, age) => {
		await expect(
			acquireStateLock(await lockWith(content, age))
		).rejects.toThrow(/is locked by/);
	});

	it.each([
		["a dead process", `${hostname()}:2147483646`, 0],
		["an expired lease", "other-pod:1", 60_000],
		["our own owner (container restart)", `${hostname()}:${process.pid}`, 0],
		["an empty file", "", 0],
		["a non-numeric pid", `${hostname()}:abc`, 0],
		["a null pid", `${hostname()}:0`, 0],
	])("takes over the lock of %s", async (_name, content, age) => {
		const dir = await lockWith(content, age);
		await acquireStateLock(dir);
		expect(await readFile(join(dir, ".lock"), "utf8")).toBe(
			`${hostname()}:${process.pid}`
		);
	});
});
