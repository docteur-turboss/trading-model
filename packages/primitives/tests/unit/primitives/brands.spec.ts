import { describe, expect, it } from "@jest/globals";
import * as p from "../../../src/primitives/index";

const PEM = "-----BEGIN CERTIFICATE-----\ndata\n-----END CERTIFICATE-----";
const NOT_FINITE = [Number.POSITIVE_INFINITY, Number.NaN];
const amount = [
	[100, 0],
	[-1, ...NOT_FINITE],
];
const signed = [[1.5, 0, -2], NOT_FINITE];
const stringId = [["id-1"], ["", 42]];

// name, accepted values, rejected values
const BRANDS: [keyof typeof p, unknown[], unknown[]][] = [
	...(["Cash", "Price", "Volume", "UnixTimestamp"] as const).map(
		(name) => [name, ...amount] as [typeof name, number[], number[]]
	),
	...(["Percentage", "Ratio", "Reward", "SharpeRatio"] as const).map(
		(name) => [name, ...signed] as [typeof name, number[], number[]]
	),
	...(
		[
			"ServiceId",
			"InstanceId",
			"Region",
			"Topic",
			"CorrelationId",
			"MessageId",
			"Version",
			"GenomeId",
			"TenantId",
			"ClientIdentity",
			"Subject",
			"Role",
			"DbUser",
			"DbName",
			"FilePath",
			"TradingSymbol",
		] as const
	).map((name) => [name, ...stringId] as [typeof name, string[], unknown[]]),
	...(["CertPem", "CaPem", "KeyPem"] as const).map(
		(name) => [name, [PEM], ["just-data"]] as [typeof name, string[], string[]]
	),
	["DbPassword", ["s3cret", ""], []],
	["Fitness", [0.95], []],
	["Bytes", [1024], []],
	["MessagePriority", [5], [1.5]],
	["DurationMs", [1000, 0], [-1, Number.POSITIVE_INFINITY]],
	["SequenceNumber", [0, 100], [-1, 1.5]],
	["DecimalPrecision", [0, 8, 15], [-1, 16, 1.5]],
	["NonNegativeInt", [0, 308], [-1, 1.5]],
	["PositiveInt", [1, 5], [0, -1, 1.5]],
	["Port", [0, 8080, 65535], [-1, 65536, 80.5]],
	["Probability", [0, 0.5, 1], [-0.1, 1.1, ...NOT_FINITE]],
	[
		"Hostname",
		["example.com", "localhost"],
		["", "bad host!", "a".repeat(254)],
	],
	["IPAddress", ["192.168.1.1", "::1", "2001:db8::1", ""], ["not-an-ip"]],
	["URLString", ["https://example.com", ""], ["not-a-url"]],
];

describe.each(BRANDS)("%s", (name, accepted, rejected) => {
	const brand = Reflect.get(p, name) as { of(value: unknown): unknown };

	it("accepts valid values and rejects the others", () => {
		for (const value of accepted) {
			expect(brand.of(value)).toBe(value);
		}
		for (const value of rejected) {
			expect(() => brand.of(value)).toThrow(RangeError);
		}
	});
});

describe("brand helpers", () => {
	it("computes amounts", () => {
		const [ten, twenty] = [p.Cash.of(10), p.Cash.of(20)];
		expect(p.Cash.add(ten, twenty)).toBe(30);
		expect(p.Cash.sub(twenty, ten)).toBe(10);
		expect(p.Cash.gt(twenty, ten)).toBe(true);
		expect(p.Cash.gt(ten, twenty)).toBe(false);
		expect(p.Cash.toNumber(ten)).toBe(10);
		expect(p.Cash.fromProduct(p.Volume.of(10), p.Price.of(5))).toBe(50);
		expect(p.Cash.round(p.Cash.of(10.567), p.DecimalPrecision.of(2))).toBe(
			10.57
		);
		expect(p.DecimalPrecision.round(10.5, p.DecimalPrecision.of(0))).toBe(11);
	});

	it("gives zeros and timestamps", () => {
		for (const brand of [p.Volume, p.Percentage, p.Reward, p.DurationMs]) {
			expect(brand.zero()).toBe(0);
		}
		const before = Date.now();
		expect(p.UnixTimestamp.now()).toBeGreaterThanOrEqual(before);
		expect(p.UnixTimestamp.add(p.UnixTimestamp.of(100), 50)).toBe(150);
	});

	it("clamps and rounds a page limit", () => {
		expect([10, 200, 0, 2.7].map((n) => p.Limit.of(n, 100))).toEqual([
			10, 100, 1, 3,
		]);
	});
});
