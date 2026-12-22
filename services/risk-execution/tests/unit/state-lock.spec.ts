import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { acquireStateLock } from "../../src/adapters/outbound/json-file";

describe("acquireStateLock", () => {
	it("refuses a lock held by a live process", async () => {
		const dir = await mkdtemp(join(tmpdir(), "risk-lock-"));
		await writeFile(join(dir, ".lock"), String(process.ppid));
		await expect(acquireStateLock(dir)).rejects.toThrow(
			/locked by live process/
		);
	});

	it("takes over the lock of a dead process", async () => {
		const dir = await mkdtemp(join(tmpdir(), "risk-lock-"));
		await writeFile(join(dir, ".lock"), "2147483646");
		await acquireStateLock(dir);
		expect(await readFile(join(dir, ".lock"), "utf8")).toBe(
			String(process.pid)
		);
	});
});
