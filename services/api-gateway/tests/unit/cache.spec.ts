import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { DurationMs } from "@trading-model/primitives/primitives";
import { ResponseCache } from "../../src/infrastructure/cache";

describe("ResponseCache", () => {
	let cache: ResponseCache;

	const set = (key: string, data: unknown, chars?: number) =>
		cache.set(key, { data, status: 200 as never, chars });

	beforeEach(() => {
		jest.useFakeTimers();
		cache = new ResponseCache(1000 as DurationMs);
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it("stores an entry until its TTL", () => {
		expect(cache.get("/v1/test")).toBeUndefined();
		set("/v1/test", { foo: "bar" });
		jest.advanceTimersByTime(999);
		expect(cache.get("/v1/test")).toMatchObject({
			data: { foo: "bar" },
			status: 200,
		});
		jest.advanceTimersByTime(501);
		expect(cache.get("/v1/test")).toBeUndefined();
	});

	it("drops the oldest entry past 1000 keys", () => {
		for (let page = 0; page <= 1000; page++) {
			set(`/v1/test?page=${page}`, page);
		}
		expect(cache.get("/v1/test?page=0")).toBeUndefined();
		expect(cache.get("/v1/test?page=1")?.data).toBe(1);
		expect(cache.get("/v1/test?page=1000")?.data).toBe(1000);
	});

	it("drops the oldest entries past 32 MB of bodies", () => {
		const mb = 1024 * 1024;
		set("/a", "a", 20 * mb);
		set("/b", "b", 10 * mb);
		set("/c", "c", 10 * mb);
		expect(cache.get("/a")).toBeUndefined();
		expect(cache.get("/b")?.data).toBe("b");

		set("/huge", "h", 33 * mb);
		expect(cache.get("/huge")).toBeUndefined();
		expect(cache.get("/c")?.data).toBe("c");
	});
});
