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

const empty = {
	load: async () => [] as any[],
	save: async (_doc: any[]): Promise<void> => undefined,
};
let outbox: Awaited<ReturnType<typeof createRiskOutbox>>;
const publishRiskEvent = (event: string, fields: Record<string, unknown>) =>
	publish(outbox, event, fields);
const replayRiskEvents = () => outbox.replay();
const onDropped = jest.fn<() => void>();
const initRiskOutbox = async (store: typeof empty) => {
	outbox = await createRiskOutbox(store, onDropped);
};

describe("publishRiskEvent", () => {
	beforeEach(() => initRiskOutbox(empty));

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
		CREATE.mockReturnValue({ publish: POST });
		POST.mockResolvedValue();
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
		CREATE.mockReturnValue({ publish: POST });
		let saved: unknown[] = [];
		const store = {
			load: async () => [] as any[],
			save: async (doc: any[]) => {
				saved = structuredClone(doc);
			},
		};
		await initRiskOutbox(store);
		POST.mockRejectedValue(new Error("down"));
		publishRiskEvent("order.transition", { mode: "paper" });
		await new Promise((resolve) => setImmediate(resolve));
		await replayRiskEvents();
		expect(saved).toHaveLength(1);

		POST.mockReset();
		POST.mockResolvedValue();
		await initRiskOutbox({
			load: async () => saved as any[],
			save: store.save,
		});
		expect(saved).toHaveLength(0);
		const [payload] = POST.mock.calls[0] ?? [];
		expect(payload).toMatchObject({ mode: "paper" });
		expect(payload.eventId).toEqual(expect.any(String));
	});

	it("writes an event before sending it and resends it under the same messageId", async () => {
		CREATE.mockReturnValue({ publish: POST });
		let file = "[]";
		const store = {
			load: async () => JSON.parse(file) as any[],
			save: async (doc: any[]) => {
				file = JSON.stringify(doc);
			},
		};
		await initRiskOutbox(store);
		POST.mockReset();
		// A send that never answers: the process stops while the bus has the event.
		POST.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue();
		publishRiskEvent("order.transition", { seq: 1 });
		publishRiskEvent("order.transition", { seq: 2 });
		await new Promise((resolve) => setImmediate(resolve));
		expect(JSON.parse(file)).toHaveLength(2);

		await initRiskOutbox(store);
		expect(POST.mock.calls.map(([payload]) => payload.seq)).toEqual([1, 1, 2]);
		const [first, again] = POST.mock.calls.map(([, meta]) => meta.messageId);
		expect(first).toEqual(expect.any(String));
		expect(again).toBe(first);
		expect(file).toBe("[]");
	});

	it("publishes a new event after the ones waiting", async () => {
		CREATE.mockReturnValue({ publish: POST });
		POST.mockReset();
		POST.mockRejectedValueOnce(new Error("down")).mockResolvedValue();
		publishRiskEvent("order.transition", { seq: 1 });
		publishRiskEvent("order.transition", { seq: 2 });
		await new Promise((resolve) => setImmediate(resolve));
		await replayRiskEvents();
		expect(POST.mock.calls.map(([payload]) => payload.seq)).toEqual([1, 1, 2]);
	});

	it("writes the events published behind a waiting one without sending them", async () => {
		CREATE.mockReturnValue({ publish: POST });
		POST.mockReset();
		POST.mockRejectedValue(new Error("down"));
		let saved: unknown[] = [];
		await initRiskOutbox({
			load: async () => [] as any[],
			save: async (doc: any[]) => {
				saved = structuredClone(doc);
			},
		});
		for (const seq of [1, 2, 3]) {
			publishRiskEvent("order.transition", { seq });
		}
		await new Promise((resolve) => setImmediate(resolve));
		expect(saved).toHaveLength(3);
		expect(POST).toHaveBeenCalledTimes(1);
	});

	it("counts the oldest event dropped when the outbox is full and tracks the depth", async () => {
		CREATE.mockReturnValue({ publish: POST });
		const full = Array.from({ length: 1000 }, () => ({
			topic: "risk.order.transitioned",
			fields: {},
		}));
		POST.mockReset();
		POST.mockRejectedValue(new Error("down"));
		await initRiskOutbox({
			load: async () => full as any[],
			save: async () => undefined,
		});
		const value = async (name: string) =>
			(await promClient.register.getSingleMetric(name)?.get())?.values[0]
				?.value;
		expect(await value("risk_outbox_pending")).toBe(1000);
		publishRiskEvent("order.transition", {});
		await new Promise((resolve) => setImmediate(resolve));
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
		CREATE.mockReturnValue({ publish: POST });
		let saved: unknown[] = [];
		await initRiskOutbox({
			load: async () => [] as any[],
			save: async (doc: any[]) => {
				saved = structuredClone(doc);
			},
		});
		POST.mockReset();
		POST.mockRejectedValue(new Error(reply));
		publishRiskEvent("kill_switch.engaged", { mode: "paper" });
		await new Promise((resolve) => setImmediate(resolve));
		await replayRiskEvents();

		expect(saved).toEqual([
			expect.objectContaining({ topic: "risk.kill-switch.engaged" }),
		]);
	});
});
