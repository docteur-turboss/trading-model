import { describe, expect, it, jest } from "@jest/globals";

const read = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/model-runtime/model-artifact-reader", () => ({
	readModelManifest: (...args: unknown[]) => read(...args),
}));

import { TrainerAdmission } from "../../src/adapters/outbound/trainer-admission";

// The reader (layout, schema, absent file) is tested in model-runtime: these cases cover what the adapter derives from it.
const admission = () =>
	new TrainerAdmission("/models").admission("BTCUSDT", "v1");

describe("TrainerAdmission reads the artifact store", () => {
	it.each<[string, unknown, Record<string, unknown>]>([
		["admits", { admission: { admissible: true } }, { admissible: true }],
		["refuses", { admission: { admissible: false } }, { admissible: false }],
		["refuses a manifest without admission", {}, { admissible: false }],
		[
			"refuses a model absent from the store",
			undefined,
			{ admissible: false, testDrawdownRatio: undefined },
		],
		[
			"derives the test drawdown ratio from the initial cash of the simulator",
			{
				metrics: { maxDrawdown: 50 },
				replay: { intervalMs: 3_600_000, simulator: { initialCash: 1000 } },
			},
			{ testDrawdownRatio: 0.05, barMs: 3_600_000 },
		],
		[
			"drops a bar length the scraper does not serve",
			{ replay: { intervalMs: 7, simulator: { initialCash: 0 } } },
			{ barMs: undefined, testDrawdownRatio: undefined },
		],
	])("%s", async (_n, manifest, expected) => {
		read.mockResolvedValueOnce(manifest);
		expect(await admission()).toMatchObject(expected);
		expect(read).toHaveBeenLastCalledWith("/models", "BTCUSDT", "v1");
	});

	it("rejects an unreadable manifest, so the caller fails closed", async () => {
		read.mockRejectedValueOnce(new SyntaxError("Unexpected end of JSON input"));
		await expect(admission()).rejects.toThrow(SyntaxError);
	});
});
