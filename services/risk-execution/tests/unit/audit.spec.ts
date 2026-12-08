import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import promClient from "prom-client";

const POST = jest.fn<(...args: any[]) => Promise<void>>();
const CREATE = jest.fn<(...args: any[]) => unknown>();

jest.mock("@trading-model/messaging-client/create-message-manager", () => ({
	createServiceBusClient: (...args: any[]) => CREATE(...args),
}));
jest.mock("../../src/infrastructure/config/env", () => ({
	ENV: { INSTANCE_ID: "risk-execution-1", SERVICE_NAME: "risk-execution" },
}));

import {
	createRiskOutbox,
	publishRiskEvent as publish,
} from "../../src/config/audit";

/** An outbox file in memory. */
function file(initial: any[] = []) {
	const disk = {
		saved: initial,
		load: async () => structuredClone(disk.saved),
		save: async (doc: any[]): Promise<void> => {
			disk.saved = structuredClone(doc);
		},
	};
	return disk;
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
let outbox: Awaited<ReturnType<typeof createRiskOutbox>>;
const publishRiskEvent = (event: string, fields: Record<string, unknown>) =>
	publish(outbox, event, fields);
const replayRiskEvents = () => outbox.replay();
const onDropped = jest.fn<() => void>();
const initRiskOutbox = async (store: ReturnType<typeof file>) => {
	outbox = await createRiskOutbox(store, onDropped);
};

describe("publishRiskEvent", () => {
	beforeEach(async () => {
		POST.mockReset();
		POST.mockResolvedValue();
		CREATE.mockReturnValue({ publish: POST });
		await initRiskOutbox(file());
	});

	it("does not throw when the bus client cannot be built", () => {
		CREATE.mockImplementationOnce(() => {
			throw new Error("REDIS_URL or REDIS_SENTINELS is required by the bus");
		});
		expect(() => publishRiskEvent("order.transition", {})).not.toThrow();
	});

	it.each([
		["order.transition", "risk.order.transitioned"],
		["kill_switch.engaged", "risk.kill-switch.engaged"],
		["kill_switch.rearmed", "risk.kill-switch.rearmed"],
	])("publishes %s as %s with its payload", async (event, topic) => {
		publishRiskEvent(event, { mode: "paper" });
		await replayRiskEvents();
		const [payload, metadata] =
			POST.mock.calls[POST.mock.calls.length - 1] ?? [];
		expect(payload).toMatchObject({ mode: "paper" });
		expect(metadata.topic).toBe(topic);
	});

	it("does not throw when the bus refuses", () => {
		POST.mockRejectedValue(new Error("down"));
		expect(() => publishRiskEvent("order.transition", {})).not.toThrow();
	});

	it("keeps a refused event in the file, replays it once, then empties the file", async () => {
		const disk = file();
		await initRiskOutbox(disk);
		POST.mockRejectedValue(new Error("down"));
		publishRiskEvent("order.transition", { mode: "paper" });
		await settle();
		await replayRiskEvents();
		expect(disk.saved).toHaveLength(1);

		POST.mockReset().mockResolvedValue();
		await initRiskOutbox(disk);
		expect(disk.saved).toHaveLength(0);
		const [payload] = POST.mock.calls[0] ?? [];
		expect(payload).toMatchObject({ mode: "paper" });
		expect(payload.eventId).toEqual(expect.any(String));
	});

	it("writes an event before sending it and resends it under the same messageId", async () => {
		const disk = file();
		await initRiskOutbox(disk);
		POST.mockReset();
		// A send that never answers: the process stops while the bus has the event.
		POST.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue();
		publishRiskEvent("order.transition", { seq: 1 });
		publishRiskEvent("order.transition", { seq: 2 });
		await settle();
		expect(disk.saved).toHaveLength(2);

		await initRiskOutbox(disk);
		expect(POST.mock.calls.map(([payload]) => payload.seq)).toEqual([1, 1, 2]);
		const [first, again] = POST.mock.calls.map(([, meta]) => meta.messageId);
		expect(first).toEqual(expect.any(String));
		expect(again).toBe(first);
		expect(disk.saved).toEqual([]);
	});

	it("publishes a new event after the ones waiting", async () => {
		POST.mockReset();
		POST.mockRejectedValueOnce(new Error("down")).mockResolvedValue();
		publishRiskEvent("order.transition", { seq: 1 });
		publishRiskEvent("order.transition", { seq: 2 });
		await settle();
		await replayRiskEvents();
		expect(POST.mock.calls.map(([payload]) => payload.seq)).toEqual([1, 1, 2]);
	});

	it("writes the events published behind a waiting one without sending them", async () => {
		POST.mockReset();
		POST.mockRejectedValue(new Error("down"));
		const disk = file();
		await initRiskOutbox(disk);
		for (const seq of [1, 2, 3]) {
			publishRiskEvent("order.transition", { seq });
		}
		await settle();
		expect(disk.saved).toHaveLength(3);
		expect(POST).toHaveBeenCalledTimes(1);
	});

	it("counts the oldest event dropped when the outbox is full and tracks the depth", async () => {
		const full = Array.from({ length: 1000 }, () => ({
			topic: "risk.order.transitioned",
			fields: {},
		}));
		POST.mockReset();
		POST.mockRejectedValue(new Error("down"));
		await initRiskOutbox(file(full));
		const value = async (name: string) =>
			(await promClient.register.getSingleMetric(name)?.get())?.values[0]
				?.value;
		expect(await value("risk_outbox_pending")).toBe(1000);
		publishRiskEvent("order.transition", {});
		await settle();
		await replayRiskEvents();
		expect(await value("risk_outbox_dropped_total")).toBe(1);
		expect(onDropped).toHaveBeenCalledTimes(1);
		expect(await value("risk_outbox_pending")).toBe(1000);
	});

	// Until Redis restarts with the new ACL user (#1241): the auth refusal must reach the outbox.
	it.each([
		"WRONGPASS invalid username-password pair or user is disabled.",
		"NOPERM User risk-execution has no permissions to run the 'xadd' command",
	])("keeps an event refused by Redis auth in the file: %s", async (reply) => {
		const disk = file();
		await initRiskOutbox(disk);
		POST.mockReset();
		POST.mockRejectedValue(new Error(reply));
		publishRiskEvent("kill_switch.engaged", { mode: "paper" });
		await settle();
		await replayRiskEvents();

		expect(disk.saved).toEqual([
			expect.objectContaining({ topic: "risk.kill-switch.engaged" }),
		]);
	});
});
