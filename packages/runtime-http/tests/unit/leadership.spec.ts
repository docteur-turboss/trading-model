import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => ({
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		debug: jest.fn(),
	}),
}));

import {
	KubernetesLease,
	LEASE_DURATION_SECONDS,
	type Lease,
	type LeaseApi,
} from "../../src/kubernetes-lease";
import type { LeaderLeasePort } from "../../src/leader-lease.port";
import {
	JOB_STOP_DEADLINE_MS,
	type LeaderJob,
	Leadership,
	SOLE_INSTANCE_LEASE,
} from "../../src/leadership";

const TIMING = { retryMs: 2000, renewDeadlineMs: 10_000 };

/** Records start/stop calls and the order of events across instances. */
function fakeJob(events: string[], name = "a") {
	const job = {
		active: false,
		start: jest.fn(() => {
			job.active = true;
			events.push(`${name}:start`);
		}),
		stop: jest.fn<() => Promise<void>>(async () => {
			job.active = false;
			events.push(`${name}:stop`);
		}),
	};
	return job;
}

let gauge = -1;
const lead = (lease: LeaderLeasePort, job: LeaderJob) =>
	new Leadership(
		lease,
		job,
		(value) => {
			gauge = value;
		},
		"Collector",
		TIMING
	);

/** One instance on a fake lease (held by default) and a fake job. */
function setup() {
	const events: string[] = [];
	const lease = {
		held: jest.fn<() => Promise<boolean>>(async () => true),
		tryAcquireOrRenew: () => lease.held(),
		release: jest.fn<() => Promise<void>>(async () => {
			events.push("release");
		}),
	};
	const job = fakeJob(events);
	return { events, lease, job, leadership: lead(lease, job) };
}

async function started(leadership: Leadership) {
	leadership.start();
	await jest.advanceTimersByTimeAsync(0);
}

const unreachable = async (): Promise<never> => {
	throw new Error("API server unreachable");
};

/**
 * In-memory Kubernetes API for one Lease: resourceVersion bumped on every
 * write, 409 on a stale resourceVersion, as the API server does.
 */
function memoryLeaseApi(): LeaseApi {
	let stored: Lease = {
		metadata: { name: "collector", resourceVersion: "1" },
	};
	return {
		async get() {
			return structuredClone(stored);
		},
		async update(lease: Lease) {
			const { resourceVersion } = stored.metadata;
			if (lease.metadata.resourceVersion !== resourceVersion) {
				return "conflict" as const;
			}
			stored = structuredClone({
				...lease,
				metadata: {
					...lease.metadata,
					resourceVersion: String(Number(resourceVersion) + 1),
				},
			});
			return structuredClone(stored);
		},
	};
}

function instance(name: string, api: LeaseApi) {
	const job = fakeJob([], name);
	const lease = new KubernetesLease(name, api, Date.now);
	return { job, leadership: lead(lease, job) };
}
type Instance = ReturnType<typeof instance>;

/** Runs the clock, watching for both pods collecting at the same time. */
async function watch(a: Instance, b: Instance, ms: number, step: number) {
	const seen = { overlaps: 0, aStoppedAt: -1, bLeadingAt: -1 };
	for (let t = step; t <= ms; t += step) {
		await jest.advanceTimersByTimeAsync(step);
		if (a.job.active && b.job.active) {
			seen.overlaps++;
		}
		if (seen.aStoppedAt < 0 && !a.job.active) {
			seen.aStoppedAt = t;
		}
		if (seen.bLeadingAt < 0 && b.leadership.leading) {
			seen.bLeadingAt = t;
		}
	}
	return seen;
}

beforeEach(() => {
	jest.useFakeTimers({ now: 0 });
	gauge = -1;
});
afterEach(() => {
	jest.useRealTimers();
});

describe("Leadership", () => {
	it("starts no cron while the lease is held by another instance", async () => {
		const { lease, job, leadership } = setup();
		lease.held.mockResolvedValue(false);

		leadership.start();
		await jest.advanceTimersByTimeAsync(30_000);

		expect(job.start).not.toHaveBeenCalled();
		expect(leadership.leading).toBe(false);
		expect(gauge).toBe(0);
		await leadership.stop();
		expect(lease.release).not.toHaveBeenCalled();
	});

	it("starts collecting on acquisition, once, and reports the gauge", async () => {
		const { job, leadership } = setup();

		leadership.start();
		await jest.advanceTimersByTimeAsync(10_000);

		expect(job.start).toHaveBeenCalledTimes(1);
		expect(gauge).toBe(1);
		await leadership.stop();
	});

	it("stops collecting when another instance holds the lease", async () => {
		const { lease, job, leadership } = setup();
		await started(leadership);

		lease.held.mockResolvedValue(false);
		await jest.advanceTimersByTimeAsync(TIMING.retryMs);

		expect(job.stop).toHaveBeenCalledTimes(1);
		expect(leadership.leading).toBe(false);
		expect(gauge).toBe(0);
		await leadership.stop();
		expect(lease.release).not.toHaveBeenCalled();
	});

	it("stops collecting once the lease could not be renewed within the deadline", async () => {
		const { lease, job, leadership } = setup();
		await started(leadership);

		lease.held.mockImplementation(unreachable);
		await jest.advanceTimersByTimeAsync(
			TIMING.renewDeadlineMs - TIMING.retryMs
		);
		expect(job.stop).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(TIMING.retryMs);
		expect(job.stop).toHaveBeenCalledTimes(1);
		await leadership.stop();
	});

	it("stops waiting for a job that does not drain, before the lease can expire", async () => {
		const { lease, job, leadership } = setup();
		job.stop.mockReturnValue(new Promise<void>(() => undefined));
		await started(leadership);
		lease.held.mockResolvedValue(false);
		await jest.advanceTimersByTimeAsync(TIMING.retryMs);
		expect(job.stop).toHaveBeenCalledTimes(1);
		// the next attempt waits for the drain, which gives up at the deadline
		lease.held = jest.fn(async () => true);
		await jest.advanceTimersByTimeAsync(JOB_STOP_DEADLINE_MS + TIMING.retryMs);
		expect(lease.held).toHaveBeenCalled();
		expect(JOB_STOP_DEADLINE_MS).toBeLessThan(
			LEASE_DURATION_SECONDS * 1000 - TIMING.renewDeadlineMs
		);
	});

	it("on stop drains the job, then releases the lease", async () => {
		const { events, leadership } = setup();
		await started(leadership);

		await leadership.stop();
		await jest.advanceTimersByTimeAsync(10_000);

		expect(events).toEqual(["a:start", "a:stop", "release"]);
		expect(gauge).toBe(0);
	});

	it("finishes the shutdown when the release fails", async () => {
		const { lease, leadership } = setup();
		lease.release.mockImplementation(unreachable);
		await started(leadership);

		await expect(leadership.stop()).resolves.toBeUndefined();
	});

	it("collects at once without a lease (single instance)", async () => {
		const events: string[] = [];
		const leadership = lead(SOLE_INSTANCE_LEASE, fakeJob(events));
		await started(leadership);
		await leadership.stop();
		expect(events).toEqual(["a:start", "a:stop"]);
	});

	it("releases a lease acquired while stopping", async () => {
		const { events, lease, job, leadership } = setup();
		let acquire: (held: boolean) => void = () => undefined;
		lease.held.mockReturnValue(
			new Promise<boolean>((resolve) => {
				acquire = resolve;
			})
		);
		await started(leadership);

		const stopping = leadership.stop();
		acquire(true);
		await stopping;

		expect(job.start).not.toHaveBeenCalled();
		expect(events).toEqual(["release"]);
	});
});

describe("two collectors on one Kubernetes Lease", () => {
	it("never collect at the same time, and hand over on release", async () => {
		const api = memoryLeaseApi();
		const a = instance("pod-a", api);
		const b = instance("pod-b", api);

		a.leadership.start();
		b.leadership.start();
		const { overlaps } = await watch(a, b, 60_000, 500);
		const [first, second] = a.leadership.leading ? [a, b] : [b, a];
		expect(first.leadership.leading).toBe(true);
		expect(second.leadership.leading).toBe(false);

		// Rolling update: the old pod drains and releases, the new one takes over
		// on its next attempt, without waiting for the lease to expire.
		const stopping = first.leadership.stop();
		await jest.advanceTimersByTimeAsync(0);
		await stopping;
		await jest.advanceTimersByTimeAsync(TIMING.retryMs);
		expect(second.leadership.leading).toBe(true);
		expect(first.job.active).toBe(false);
		expect(overlaps).toBe(0);
		await second.leadership.stop();
	});

	it("a crashed holder is replaced only after the lease expired, never before", async () => {
		const api = memoryLeaseApi();
		// pod-a loses the API server (partition) without releasing.
		let partitioned = false;
		const a = instance("pod-a", {
			get: () => (partitioned ? unreachable() : api.get()),
			update: (lease) => (partitioned ? unreachable() : api.update(lease)),
		});
		await started(a.leadership);
		expect(a.leadership.leading).toBe(true);

		partitioned = true;
		const b = instance("pod-b", api);
		b.leadership.start();
		const { overlaps, bLeadingAt } = await watch(a, b, 30_000, 500);
		expect(overlaps).toBe(0);
		expect(a.leadership.leading).toBe(false); // gave up at the renew deadline
		// pod-b waited the lease duration (15 s) from when it first saw the lease.
		expect(bLeadingAt).toBeGreaterThanOrEqual(15_000);
		expect(bLeadingAt).toBeLessThanOrEqual(15_000 + TIMING.retryMs);
		await a.leadership.stop();
		await b.leadership.stop();
	});

	it("a holder whose API calls hang stops at the renew deadline, before the successor starts", async () => {
		const api = memoryLeaseApi();
		// pod-a's calls stay pending far past the deadline (slow API server, no error).
		let hanging = false;
		const slow = <T>(call: () => Promise<T>): Promise<T> =>
			hanging
				? new Promise((resolve) => setTimeout(() => resolve(call()), 60_000))
				: call();
		const a = instance("pod-a", {
			get: () => slow(() => api.get()),
			update: (lease) => slow(() => api.update(lease)),
		});
		await started(a.leadership);
		expect(a.leadership.leading).toBe(true);
		const lastRenewal = Date.now();

		hanging = true;
		const b = instance("pod-b", api);
		b.leadership.start();
		const seen = await watch(a, b, 30_000, 100);
		expect(seen.overlaps).toBe(0);
		expect(seen.aStoppedAt).toBeGreaterThan(0);
		expect(seen.aStoppedAt - lastRenewal).toBeLessThanOrEqual(
			TIMING.renewDeadlineMs
		);
		expect(seen.bLeadingAt).toBeGreaterThan(seen.aStoppedAt);
		hanging = false; // let the pending calls end so stop() can await them
		await jest.advanceTimersByTimeAsync(60_000);
		await a.leadership.stop();
		await b.leadership.stop();
	});
});
