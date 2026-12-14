import { describe, expect, it } from "@jest/globals";
import { enrich } from "../../../src/domain/enrichment";

const ASSETS = [
	{ id: "AAPL", entityNames: ["Apple Inc.", "Apple"] },
] as never[];

describe("enrich", () => {
	it.each([
		["Apple sued over patents", ["AAPL"], ["litigation"]],
		["Apple Inc.: a class-action Lawsuit", ["AAPL"], ["litigation"]],
		["States sue Apple; jury to indict", ["AAPL"], ["litigation"]],
		["apple harvest issue, Applebee's pursued growth", [], []],
	])("%s", (text, assetIds, eventTypes) => {
		expect(enrich(text, ASSETS)).toEqual({ assetIds, eventTypes });
	});
});
