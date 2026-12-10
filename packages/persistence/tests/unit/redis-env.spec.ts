import { describe, expect, it } from "@jest/globals";
import { redisConnectionFromEnv } from "../../src/redis-env";

describe("redisConnectionFromEnv", () => {
	it("should connect to REDIS_URL with the ACL user of the service", () => {
		expect(
			redisConnectionFromEnv({
				REDIS_URL: " redis://redis-headless:6380 ",
				REDIS_USERNAME: "audit-logger",
				REDIS_PASSWORD: "service-pw",
			})
		).toEqual({
			url: "redis://redis-headless:6380",
			username: "audit-logger",
			password: "service-pw",
			tls: undefined,
		});
	});

	it("should keep clear connections in optional mode, even with a CA", () => {
		expect(
			redisConnectionFromEnv({
				REDIS_URL: "redis://redis:6379",
				REDIS_TLS_MODE: "optional",
				REDIS_TLS_CA: "/etc/redis-tls/ca.crt",
				REDIS_PASSWORD: "",
			})
		).toEqual({
			url: "redis://redis:6379",
			username: undefined,
			password: undefined,
			tls: undefined,
		});
	});

	it("should turn TLS on in required mode, with the default server name", () => {
		expect(
			redisConnectionFromEnv({
				REDIS_URL: "redis://redis:6380",
				REDIS_TLS_MODE: "required",
				REDIS_TLS_CA: "/etc/redis-tls/ca.crt",
			})
		).toMatchObject({
			tls: { caPath: "/etc/redis-tls/ca.crt", servername: "redis" },
		});
	});

	it("should refuse required mode without a CA and an unknown mode", () => {
		expect(() =>
			redisConnectionFromEnv({
				REDIS_URL: "redis://r:1",
				REDIS_TLS_MODE: "required",
			})
		).toThrow("REDIS_TLS_CA");
		expect(() =>
			redisConnectionFromEnv({
				REDIS_URL: "redis://r:1",
				REDIS_TLS_MODE: "on" as never,
			})
		).toThrow("optional or required");
	});

	it("should leave Redis off when nothing is configured", () => {
		expect(redisConnectionFromEnv({ REDIS_URL: "" })).toBeUndefined();
		expect(redisConnectionFromEnv({})).toBeUndefined();
	});
});
