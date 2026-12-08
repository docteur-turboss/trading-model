import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
	MODEL_SYMBOL_PATTERN,
	readModelFile,
	readModelManifest,
} from "../src/model-artifact-reader";

const VERSION = "20261125T010203Z-0123456789ab";
let root: string;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "model-reader-"));
	await mkdir(join(root, "BTC-USDT", VERSION), { recursive: true });
	await writeFile(join(root, "BTC-USDT", VERSION, "weights.f32"), "abc");
	await writeFile(join(root, "BTC-USDT", VERSION, "manifest.json"), "{}");
	await writeFile(join(root, "weights.f32"), "outside");
});
afterAll(() => rm(root, { recursive: true, force: true }));

const read = (symbol: string, version = VERSION, file = "weights.f32") =>
	readModelFile(root, symbol, version, file);

describe("readModelFile", () => {
	it("reads an existing file", async () => {
		expect((await read("BTC-USDT"))?.toString()).toBe("abc");
	});

	it("rethrows any error but ENOENT", async () => {
		// a directory read fails with EISDIR
		await expect(read("BTC-USDT", VERSION, ".")).rejects.toMatchObject({
			code: "EISDIR",
		});
	});

	it.each([
		["an absent file", "ETH-USDT", VERSION],
		["an invalid version", "BTC-USDT", "v1"],
		["the symbol ..", "..", VERSION],
		["the symbol .", ".", VERSION],
	])("returns undefined for %s", async (_name, symbol, version) => {
		expect(await read(symbol, version)).toBe(undefined);
	});

	it.each([
		["BTC-USDT", true],
		["BTCUSDT", true],
		["..", false],
		[".", false],
	])("symbol pattern on %p: %p", (symbol, valid) => {
		expect(MODEL_SYMBOL_PATTERN.test(symbol)).toBe(valid);
	});
});

describe("readModelManifest", () => {
	it("is undefined when absent and throws when the schema fails", async () => {
		expect(await readModelManifest(root, "ETH-USDT", VERSION)).toBe(undefined);
		await expect(
			readModelManifest(root, "BTC-USDT", VERSION)
		).rejects.toThrow();
	});
});
