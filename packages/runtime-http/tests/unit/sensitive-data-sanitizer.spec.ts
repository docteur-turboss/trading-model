import { describe, expect, it } from "@jest/globals";
import {
	isSensitiveKey,
	safeStringify,
} from "../../src/sensitive-data-sanitizer";

const shared = { a: 1 };
const circular: Record<string, unknown> = { a: 1 };
circular.self = circular;

describe("isSensitiveKey", () => {
	it.each([
		"accessToken",
		"instanceToken",
		"x-api-key",
		"signature",
		"X-Signature",
		"hmac",
		"password",
		"Authorization",
		"set-cookie",
		"ip",
		"x-forwarded-for",
		"client_ip",
		"apiSecret",
		"tls_cert",
		"tlsKey",
		"tlsCa",
		"certificatePath",
		"keyCertificatePath",
		"rootCaCertPath",
		"db_password",
	])("masks %s", (key) => {
		expect(isSensitiveKey(key)).toBe(true);
	});

	it.each(["symbol", "keyCount", "monkey", "cacheKey", "idempotencyKey"])(
		"keeps %s readable",
		(key) => {
			expect(isSensitiveKey(key)).toBe(false);
		}
	);
});

describe("safeStringify", () => {
	it.each([
		["normal objects", { a: 1, b: "hello" }, '{"a":1,"b":"hello"}'],
		["BigInt values", { big: BigInt(123) }, '{"big":"123"}'],
		["circular references", circular, '{"a":1,"self":"[Circular]"}'],
		[
			"shared non-circular references",
			{ x: shared, y: shared },
			'{"x":{"a":1},"y":{"a":1}}',
		],
		["sensitive keys", { password: "secret" }, '{"password":"[REDACTED]"}'],
	])("should stringify %s", (_case, value, expected) => {
		expect(safeStringify(value)).toBe(expected);
	});
});
