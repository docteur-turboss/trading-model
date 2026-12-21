import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../../src/config/dlq-cli", () => ({}));

import { runDlqCli } from "../../src/application/dlq-cli";

function cli(found: Record<string, boolean> = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const publish = jest.fn(async (..._args: any[]) => undefined);
	const streams = {
		list: jest.fn(async (..._args: any[]) => [{ id: "1-0" }]),
		replay: jest.fn(async (_topic: string, id: string) => found[id] ?? true),
		delete: jest.fn(async (_topic: string, id: string) => found[id] ?? true),
	};
	return {
		out,
		err,
		publish,
		streams,
		run: (args: string[]) =>
			runDlqCli(args, {
				streams,
				publish: publish as never,
				out: (text) => out.push(text),
				err: (text) => err.push(text),
			}),
	};
}

describe("dlq-cli", () => {
	it.each([
		[[], undefined],
		[["5-0"], "5-0"],
	])("lists the dead letters of a topic after %j", async (cursor, after) => {
		const { run, out, streams } = cli();

		await expect(run(["op-01", "list", "t", ...cursor])).resolves.toBe(0);

		expect(streams.list).toHaveBeenCalledWith("t", after);
		expect(JSON.parse(out[0] as string)).toEqual([{ id: "1-0" }]);
	});

	it("replays entries and records dlq.replay.completed with the operator as actor", async () => {
		const { run, publish } = cli({ "2-0": false });

		await expect(run(["op-01", "replay", "t", "1-0", "2-0"])).resolves.toBe(1);

		expect(publish).toHaveBeenCalledWith(
			"dlq.replay.completed",
			expect.objectContaining({
				topic: "t",
				ids: ["1-0"],
				replayed: 1,
				failed: 1,
				actor: "op-01",
			})
		);
		const [[, asked], [, done]] = publish.mock.calls;
		expect(asked).toEqual({
			batchId: done.batchId,
			topic: "t",
			ids: ["1-0", "2-0"],
			replayed: 0,
			failed: 0,
			actor: "op-01",
		});
	});

	it("publishes the audit event for the entries done before an error, then rethrows", async () => {
		const { run, publish, streams, err } = cli();
		streams.replay
			.mockResolvedValueOnce(true)
			.mockRejectedValueOnce(new Error("redis down"));

		await expect(run(["op-01", "replay", "t", "1-0", "2-0"])).rejects.toThrow(
			"redis down"
		);
		expect(publish).toHaveBeenCalledWith(
			"dlq.replay.completed",
			expect.objectContaining({ replayed: 1, failed: 1 })
		);
		expect(err).toEqual([]);

		streams.delete.mockRejectedValueOnce(new Error("redis down"));
		await expect(run(["op-01", "delete", "t", "1-0"])).rejects.toThrow(
			"redis down"
		);
		expect(err).toEqual(["not deleted: 1-0"]);

		streams.delete.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		publish.mockClear();
		await run(["op-01", "delete", "t", "1-0", "2-0"]);
		expect(publish).toHaveBeenLastCalledWith("dlq.entries.deleted", {
			topic: "t",
			ids: ["1-0"],
			deleted: 1,
			actor: "op-01",
		});
	});

	it.each(["delete", "replay"] as const)(
		"does no %s when the audit event is not published",
		async (command) => {
			const { run, publish, streams } = cli();
			publish.mockRejectedValueOnce(new Error("bus down"));

			await expect(run(["op-01", command, "t", "1-0"])).rejects.toThrow(
				"bus down"
			);
			expect(streams[command]).not.toHaveBeenCalled();
		}
	);

	it("deletes entries and records dlq.entries.deleted", async () => {
		const { run, publish, streams } = cli();

		await expect(run(["op-01", "delete", "t", "1-0"])).resolves.toBe(0);

		expect(streams.delete).toHaveBeenCalledWith("t", "1-0");
		expect(publish).toHaveBeenCalledWith("dlq.entries.deleted", {
			topic: "t",
			ids: ["1-0"],
			deleted: 1,
			actor: "op-01",
		});
	});

	it.each(["a@b", "first last", "first.last", "jean_dupont"])(
		"refuses the operator %j before any stream access",
		async (actor) => {
			const { run, err, publish, streams } = cli();

			await expect(run([actor, "delete", "t", "1-0"])).resolves.toBe(2);

			expect(err[0]).toContain("pseudonym");
			expect(err[0]).not.toContain(actor);
			expect(streams.delete).not.toHaveBeenCalled();
			expect(publish).not.toHaveBeenCalled();
		}
	);

	it.each([
		[[]],
		[["op-01", "replay", "t"]],
		[["op-01", "list", "t", "1-0", "2-0"]],
		[["op-01", "purge", "t"]],
	])("prints the usage and exits 2 for %j", async (args) => {
		const { run, err, publish } = cli();

		await expect(run(args)).resolves.toBe(2);

		expect(err[0]).toContain("audit-logger pod");
		expect(publish).not.toHaveBeenCalled();
	});
});
