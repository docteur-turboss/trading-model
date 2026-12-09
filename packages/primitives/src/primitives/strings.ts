import { type BrandedString, createStringBrand } from "./branded-utils";

export enum DataSource {
	Binance = "binance",
}

export type TradingSymbol = string & { readonly brand: "TradingSymbol" };
export const TradingSymbol =
	createStringBrand<"TradingSymbol">("TradingSymbol");

export type IPAddress = string & { readonly brand: "IPAddress" };

const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^[0-9a-fA-F:]+$/;

export const IPAddress = {
	of(value: string): IPAddress {
		if (value.length > 0 && !(IPV4_RE.test(value) || IPV6_RE.test(value))) {
			throw new RangeError(
				`IPAddress must be a valid IPv4 or IPv6 address, got ${value}`
			);
		}
		return value as IPAddress;
	},
};

export type URLString = string & { readonly brand: "URLString" };

export const URLString = {
	of(value: string): URLString {
		if (value.length === 0) {
			return value as URLString;
		}
		try {
			new URL(value);
			return value as URLString;
		} catch {
			throw new RangeError(`URLString must be a valid URL, got ${value}`);
		}
	},
};

const pemValidator = (type: string) => (value: string) => {
	if (!value.includes("-----BEGIN")) {
		throw new RangeError(
			`${type} must be a valid PEM, got ${JSON.stringify(value.slice(0, 60))}`
		);
	}
};

export type CertPem = BrandedString<"CertPem">;
export const CertPem = createStringBrand("CertPem", pemValidator("CertPem"));

export type CaPem = BrandedString<"CaPem">;
export const CaPem = createStringBrand("CaPem", pemValidator("CaPem"));

export type KeyPem = BrandedString<"KeyPem">;
export const KeyPem = createStringBrand("KeyPem", pemValidator("KeyPem"));

export type DbUser = BrandedString<"DbUser">;
export const DbUser = createStringBrand("DbUser");
export type DbPassword = BrandedString<"DbPassword">;
export const DbPassword = createStringBrand("DbPassword", undefined, true);
export type DbName = BrandedString<"DbName">;
export const DbName = createStringBrand("DbName");

export type Topic = BrandedString<"Topic">;
export const Topic = createStringBrand("Topic");
export type CorrelationId = BrandedString<"CorrelationId">;
export const CorrelationId = createStringBrand("CorrelationId");
export type MessageId = BrandedString<"MessageId">;
export const MessageId = createStringBrand("MessageId");
