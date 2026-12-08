import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { runCli } from "../../src/run-cli";

describe("runCli", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	async function run(main: () => Promise<number>) {
		const exit = jest
			.spyOn(process, "exit")
			.mockImplementation((() => undefined) as never);
		runCli(main);
		await new Promise((r) => setImmediate(r));
		return exit;
	}

	it("exits with the code of main", async () => {
		expect(await run(async () => 3)).toHaveBeenCalledWith(3);
	});

	it("logs the message and exits 1 on rejection", async () => {
		const err = jest
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		const exit = await run(async () => {
			throw new Error("boom");
		});
		expect(err).toHaveBeenCalledWith("boom");
		expect(exit).toHaveBeenCalledWith(1);
	});
});
