import { describe, expect, it, jest } from "@jest/globals";
import {
	createGithubTasks,
	parseDecision,
} from "../../src/adapters/outbound/github-tasks";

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

describe("parseDecision", () => {
	it("reads options with advantage and cost, and the recommendation; free text gives none", () => {
		const r = parseDecision(
			"@docteur-turboss voici\n1. **Garder**\n   - Avantages : simple\n   - Inconvénients : lent\n2. Changer\nJe recommande l'option 1."
		);
		expect(r.options).toEqual([
			{
				number: 1,
				label: "Garder",
				atout: "Avantages : simple",
				consequence: "Inconvénients : lent",
			},
			{ number: 2, label: "Changer" },
		]);
		expect(r.recommendation).toBe("Je recommande l'option 1.");
		expect(parseDecision("")).toEqual({
			options: [],
			recommendation: undefined,
		});
	});
});

describe("github tasks", () => {
	it("without token: not configured, no call", async () => {
		const fetchFn = jest.fn<typeof fetch>();
		expect(await make(fetchFn, undefined).tasks.get()).toEqual({
			configured: false,
		});
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("a decision whose comments cannot be read is still listed, without options", async () => {
		const fetchFn = jest
			.fn<typeof fetch>()
			.mockImplementation(async (url) =>
				String(url).includes("/comments")
					? json({}, 503)
					: json(String(url).includes("labels=") ? [] : [issue(1, ["manuel"])])
			);
		const r = await make(fetchFn, "t").tasks.get();
		expect(r).toMatchObject({ total: 1, stale: false });
		expect(
			(r as { groups: { decide: { options: unknown[] }[] } }).groups.decide[0]
				.options
		).toEqual([]);
	});

	it("groups issues and pull requests, caches, then serves the last list when GitHub is down", async () => {
		const fetchFn = jest
			.fn<typeof fetch>()
			.mockImplementation(async (url) =>
				String(url).includes("/comments")
					? json([{ body: "@docteur-turboss\n1. Garder\nRecommande 1" }])
					: String(url).includes("labels=merge-humain")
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
		expect(g.decide[0]).toMatchObject({
			options: [{ number: 1, label: "Garder" }],
			recommendation: "Recommande 1",
		});
		expect(fetchFn).toHaveBeenCalledTimes(4);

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
