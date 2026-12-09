import { describe, expect, it } from "@jest/globals";
import { anonymizeIp } from "../../src/shared/anonymize-ip";

describe("anonymizeIp", () => {
	it("returns undefined for empty input", () => {
		expect(anonymizeIp(undefined)).toBeUndefined();
		expect(anonymizeIp(null)).toBeUndefined();
		expect(anonymizeIp("")).toBeUndefined();
	});

	it.each([
		["::ffff:203.0.113.7", "203.0.113.0"],
		["192.168.1.42", "192.168.1.0"],
		["no-dot", "no-dot"],
		// IPv6 is truncated to its /48.
		["2001:db8:85a3:0:0:8a2e:370:7334", "2001:db8:85a3::"],
		["2a01:e0a:1:2:3:4:5:6", "2a01:e0a:1::"],
		["2001:db8::1", "2001:db8:0::"],
		["fe80::1234:5678", "fe80:0:0::"],
		["::1", "0:0:0::"],
	])("anonymizes %s", (input, expected) => {
		expect(anonymizeIp(input)).toBe(expected);
	});
});
