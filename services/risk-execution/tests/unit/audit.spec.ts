import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import promClient from "prom-client";

const POST = jest.fn<(...args: any[]) => Promise<void>>();
const CREATE = jest.fn<(...args: any[]) => unknown>();

jest.mock("@trading-model/messaging-client/create-bus-client", () => ({
	createServiceBusClient: (...args: any[]) => CREATE(...args),
}));
jest.mock("../../src/config/env", () => ({
	ENV: { INSTANCE_ID: "risk-execution-1", SERVICE_NAME: "risk-execution" },
}));

import { randomUUID } from "node:crypto";
import { CorrelationId } from "@trading-model/primitives/primitives";
import { runWithCorrelationId } from "@trading-model/runtime-http/correlation-id";
import { createRiskOutbox, publishRiskEvent } from "../../src/config/audit";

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
const publish = (event: string, fields: Record<string, unknown>) =>
	publishRiskEvent(outbox, event, fields);
const onDropped = jest.fn<() => void>();
const init = async (disk = file(), side = file()) => {
	outbox = await createRiskOutbox(disk, side, onDropped);
	return disk;
};

describe("publishRiskEvent", () => {
	beforeEach(async () => {
		POST.mockReset().mockResolvedValue();
		CREATE.mockReturnValue({ publish: POST });
		await init();
	});

	it("does not throw when the bus client cannot be built", () => {
		CREATE.mockImplementationOnce(() => {
			throw new Error("REDIS_URL is required by the bus");
		});
		expect(() => publish("order.transition", {})).not.toThrow();
	});

	it.each([
		["order.transition", "risk.order.transitioned"],
		["kill_switch.engaged", "risk.kill-switch.engaged"],
		["kill_switch.rearmed", "risk.kill-switch.rearmed"],
		["kill_switch.rearm_refused", "risk.kill-switch.rearm-refused"],
		["limits.loaded", "risk.limits.loaded"],
	])("publishes %s as %s with its payload", async (event, topic) => {
		publish(event, { mode: "paper" });
		await outbox.replay();
		const [published, payload, options] =
			POST.mock.calls[POST.mock.calls.length - 1] ?? [];
		expect(payload).toMatchObject({ mode: "paper" });
		expect(published).toBe(topic);
		expect(options.requireSubscriber).toBe(true);
	});

	it("carries the request correlationId; an old file entry without one replays", async () => {
		const id = CorrelationId.of(randomUUID());
		runWithCorrelationId(id, () => publish("order.transition", {}));
		await outbox.replay();
		expect(POST.mock.calls[0][2].correlationId).toBe(id);
		POST.mockClear();
		await init(file([{ topic: "risk.limits.loaded", fields: {} }]));
		expect(POST).toHaveBeenCalledTimes(1);
	});

	it("keeps a refused event in the file, replays it once, then empties the file", async () => {
		const disk = await init();
		POST.mockRejectedValue(new Error("down"));
		publish("order.transition", { mode: "paper" });
		await settle();
		await outbox.replay();
		expect(disk.saved).toHaveLength(1);

		POST.mockReset().mockResolvedValue();
		await init(disk);
		expect(disk.saved).toHaveLength(0);
		const [, payload] = POST.mock.calls[0] ?? [];
		expect(payload).toMatchObject({ mode: "paper" });
		expect(payload.eventId).toEqual(expect.any(String));
	});

	it("writes an event before sending it and resends it under the same messageId", async () => {
		const disk = await init();
		POST.mockReset();
		// A send that never answers: the process stops while the bus has the event.
		POST.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue();
		publish("order.transition", { seq: 1 });
		publish("order.transition", { seq: 2 });
		await settle();
		expect(disk.saved).toHaveLength(2);

		await init(disk);
		expect(POST.mock.calls.map(([, payload]) => payload.seq)).toEqual([
			1, 1, 2,
		]);
		const [first, again] = POST.mock.calls.map(
			([, , options]) => options.messageId
		);
		expect(first).toEqual(expect.any(String));
		expect(again).toBe(first);
		expect(disk.saved).toEqual([]);
	});

	it("flushed waits for the slow file write of both queues, not for the bus", async () => {
		let release: () => void = () => undefined;
		const disk = file();
		let hold = false;
		const slow = {
			...disk,
			save: (doc: any[]) =>
				hold
					? new Promise<void>((resolve) => {
							release = () => resolve(disk.save(doc));
						})
					: disk.save(doc),
		};
		await init(file(), slow);
		hold = true;
		POST.mockReset().mockReturnValue(new Promise(() => undefined));
		publish("limits.loaded", {});
		let done = false;
		const flushed = outbox.flushed().then(() => {
			done = true;
		});
		await settle();
		expect(done).toBe(false);
		release();
		await flushed;
		expect(disk.saved).toHaveLength(1);
	});

	it.each(["limits.loaded", "kill_switch.rearm_refused"])(
		"does not hold the kill switch behind a refused %s",
		async (event) => {
			const [disk, side] = [file(), file()];
			await init(disk, side);
			POST.mockReset().mockImplementation(async (topic) => {
				if (topic !== "risk.kill-switch.engaged") {
					throw new Error("NOPERM");
				}
			});
			publish(event, {});
			await settle();
			publish("kill_switch.engaged", {});
			await settle();
			await outbox.idle();
			expect(disk.saved).toEqual([]);
			expect(side.saved).toHaveLength(1);
			const depth = await promClient.register
				.getSingleMetric("risk_outbox_pending")
				?.get();
			expect(depth?.values[0]?.value).toBe(1);
		}
	);

	it("publishes a new event after the ones waiting", async () => {
		POST.mockReset()
			.mockRejectedValueOnce(new Error("down"))
			.mockResolvedValue();
		publish("order.transition", { seq: 1 });
		publish("order.transition", { seq: 2 });
		await settle();
		await outbox.replay();
		expect(POST.mock.calls.map(([, payload]) => payload.seq)).toEqual([
			1, 1, 2,
		]);
	});

	it("writes the events published behind a waiting one without sending them", async () => {
		POST.mockReset().mockRejectedValue(new Error("down"));
		const disk = await init();
		for (const seq of [1, 2, 3]) {
			publish("order.transition", { seq });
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
		POST.mockReset().mockRejectedValue(new Error("down"));
		await init(file(full));
		const value = async (name: string) =>
			(await promClient.register.getSingleMetric(name)?.get())?.values[0]
				?.value;
		expect(await value("risk_outbox_pending")).toBe(1000);
		publish("order.transition", {});
		await settle();
		await outbox.replay();
		expect(await value("risk_outbox_dropped_total")).toBe(1);
		expect(onDropped).toHaveBeenCalledTimes(1);
		expect(await value("risk_outbox_pending")).toBe(1000);
	});

	it("counts a failed file write as a dropped event and still posts the event", async () => {
		const disk = await init();
		onDropped.mockClear();
		disk.save = async () => {
			throw new Error("disk full");
		};
		publish("order.transition", {});
		await settle();
		expect(onDropped).toHaveBeenCalled();
		expect(POST).toHaveBeenCalledTimes(1);
	});

	// Until Redis restarts with the new ACL user (#1241): the auth refusal must reach the outbox.
	it.each([
		"WRONGPASS invalid username-password pair or user is disabled.",
		"NOPERM User risk-execution has no permissions to run the 'xadd' command",
	])("keeps an event refused by Redis auth in the file: %s", async (reply) => {
		const disk = await init();
		POST.mockReset().mockRejectedValue(new Error(reply));
		publish("kill_switch.engaged", { mode: "paper" });
		await settle();
		await outbox.replay();

		expect(disk.saved).toEqual([
			expect.objectContaining({ topic: "risk.kill-switch.engaged" }),
		]);
	});
});
