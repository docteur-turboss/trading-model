import { describe, expect, it, jest } from "@jest/globals";
import { createGithubTasks } from "../../src/adapters/outbound/github-tasks";

const issue = (number: number, labels: string[], pr = false) => ({
	number,
	title: `t${number}`,
	html_url: `https://github.com/o/r/${number}`,
	labels: labels.map((name) => ({ name })),
	...(pr ? { pull_request: {} } : {}),
});
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

function make(fetchFn: typeof fetch, token: string | undefined) {
	let t = 0;
	const tasks = createGithubTasks({
		token,
		repository: "o/r",
		ttlMs: 1000,
		fetchFn,
		now: () => t,
	});
	return {
		tasks,
		tick: (ms: number) => {
			t += ms;
		},
	};
}

describe("github tasks", () => {
	it("without token: not configured, no call", async () => {
		const fetchFn = jest.fn<typeof fetch>();
		expect(await make(fetchFn, undefined).tasks.get()).toEqual({
			configured: false,
		});
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("groups issues and pull requests, caches, then serves the last list when GitHub is down", async () => {
		const fetchFn = jest
			.fn<typeof fetch>()
			.mockImplementation(async (url) =>
				String(url).includes("labels=merge-humain")
					? json([issue(9, ["merge-humain"], true)])
					: json([
							issue(1, ["manuel"]),
							issue(2, ["agent:awaiting-admin", "agent"]),
							issue(3, ["agent"]),
							issue(4, ["agent", "manuel", "bloqué:cluster-prod"]),
							issue(5, ["merge-humain"], true),
							issue(6, ["bug"]),
						])
			);
		const { tasks, tick } = make(fetchFn, "secret-token");
		const first = await tasks.get();
		expect(first).toMatchObject({ total: 5, stale: false });
		const g = (first as { groups: Record<string, { number: number }[]> })
			.groups;
		expect(
			Object.fromEntries(
				Object.entries(g).map(([k, v]) => [k, v.map((i) => i.number)])
			)
		).toEqual({
			decide: [1, 2],
			withClaude: [3],
			authorize: [9],
			paused: [4],
		});
		await tasks.get();
		expect(fetchFn).toHaveBeenCalledTimes(2);

		tick(2000);
		fetchFn.mockImplementation(async () => json({}, 503));
		expect(await tasks.get()).toMatchObject({
			total: 5,
			stale: true,
			fetchedAt: first.configured && first.fetchedAt,
		});
	});

	it("GitHub down with nothing cached: rejects, token not in the message", async () => {
		const { tasks } = make(
			jest.fn<typeof fetch>().mockResolvedValue(json({}, 500)),
			"secret-token"
		);
		await expect(tasks.get()).rejects.toThrow("GitHub answered 500");
		await expect(tasks.get()).rejects.not.toThrow("secret-token");
	});
});
