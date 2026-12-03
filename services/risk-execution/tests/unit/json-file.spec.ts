import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const calls: string[] = [];
let dirOpenError: NodeJS.ErrnoException | null = null;

jest.mock("node:fs/promises", () => ({
	mkdir: async () => {
		calls.push("mkdir");
	},
	rename: async () => {
		calls.push("rename");
	},
	readFile: async () => "{}",
	readdir: async () => ["state.json", "state.json.tmp-1", "other.json.tmp-2"],
	rm: async (path: string) => {
		calls.push(`rm:${path.split(/[/\\]/).pop()}`);
	},
	open: async (_path: string, flags: string) => {
		const kind = flags === "w" ? "file" : "dir";
		if (kind === "dir" && dirOpenError) {
			throw dirOpenError;
		}
		calls.push(`open:${kind}`);
		return {
			writeFile: async () => calls.push("write"),
			sync: async () => calls.push(`sync:${kind}`),
			close: async () => calls.push(`close:${kind}`),
		};
	},
}));

import { JsonFile } from "../../src/adapters/outbound/json-file";

describe("JsonFile", () => {
	beforeEach(() => {
		calls.length = 0;
		dirOpenError = null;
	});

	it("removes its own orphan temporary files on load", async () => {
		await new JsonFile("/data/state.json").load();
		expect(calls).toEqual(["rm:state.json.tmp-1"]);
	});

	it("syncs the temporary file before rename and the directory after", async () => {
		await new JsonFile("/data/state.json").save({ a: 1 });
		expect(calls).toEqual([
			"mkdir",
			"open:file",
			"write",
			"sync:file",
			"close:file",
			"rename",
			"open:dir",
			"sync:dir",
			"close:dir",
		]);
	});

	it("writes unchanged content once, and again after a failed write", async () => {
		const file = new JsonFile("/data/state.json");
		const renames = () => calls.filter((call) => call === "rename").length;
		dirOpenError = Object.assign(new Error("io"), { code: "EIO" });
		await expect(file.save({ a: 1 })).rejects.toThrow("io");
		dirOpenError = null;
		await file.save({ a: 1 });
		await file.save({ a: 1 });
		expect(renames()).toBe(2);
		await file.save({ a: 2 });
		expect(renames()).toBe(3);
	});

	it("ignores a platform that refuses to open a directory", async () => {
		dirOpenError = Object.assign(new Error("denied"), { code: "EPERM" });
		await expect(
			new JsonFile("/data/state.json").save({})
		).resolves.toBeUndefined();
	});

	it("rethrows any other directory error", async () => {
		dirOpenError = Object.assign(new Error("io"), { code: "EIO" });
		await expect(new JsonFile("/data/state.json").save({})).rejects.toThrow(
			"io"
		);
	});
});
