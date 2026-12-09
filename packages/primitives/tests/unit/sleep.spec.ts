import { describe, expect, it, jest } from "@jest/globals";
import { sleep } from "../../src/sleep";

describe("sleep", () => {
	it("resolves after the delay", async () => {
		jest.useFakeTimers();

		const promise = sleep(1000);
		jest.advanceTimersByTime(1000);

		await expect(promise).resolves.toBeUndefined();
		jest.useRealTimers();
	});
});
