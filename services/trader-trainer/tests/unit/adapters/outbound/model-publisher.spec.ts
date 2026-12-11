import { describe, expect, it, jest } from "@jest/globals";
import { ModelPublisher } from "../../../../src/adapters/outbound/model-publisher";

const publish = jest.fn<(...args: any[]) => any>();
const publisher = new ModelPublisher({ publish } as any, {
	trainerId: "trader-trainer",
	instanceId: "i1",
});
const send = async (symbol: string, version: string) => {
	publish.mockClear();
	await publisher.publish(
		symbol as any,
		{ network: {} } as any,
		{ version, sha256: "x" } as any
	);
	return publish.mock.calls[0][1].messageId;
};

describe("ModelPublisher messageId", () => {
	it("is stable per (symbol, version)", async () => {
		const a = await send("BTCUSDT", "v1");
		expect(await send("BTCUSDT", "v1")).toBe(a);
		expect(await send("BTCUSDT", "v2")).not.toBe(a);
		expect(await send("ETHUSDT", "v1")).not.toBe(a);
	});
});
