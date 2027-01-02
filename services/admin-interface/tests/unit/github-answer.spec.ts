import { describe, expect, it, jest } from "@jest/globals";
import { createGithubAnswer } from "../../src/adapters/outbound/github-answer";

function setup(
	opts: { listed?: boolean; state?: string; token?: string } = {}
) {
	const fetchFn = jest.fn<
		(url: string, init?: RequestInit) => Promise<Response>
	>(
		async (_url, init) =>
			new Response(
				JSON.stringify(
					init?.method === "POST"
						? { html_url: "https://github.com/o/r/issues/7#c1" }
						: { state: opts.state ?? "open" }
				),
				{ status: 200 }
			)
	);
	const answer = createGithubAnswer({
		token: "token" in opts ? opts.token : "w",
		repository: "o/r",
		isListed: async () => opts.listed ?? true,
		fetchFn: fetchFn as unknown as typeof fetch,
	});
	const posts = () =>
		fetchFn.mock.calls.filter(([, i]) => i?.method === "POST");
	return { answer, posts };
}

describe("createGithubAnswer", () => {
	it("publishes the text byte for byte, once for a double send", async () => {
		const { answer, posts } = setup();
		const text = "  Oui, option 2.\n";
		const [a, b] = await Promise.all([
			answer.post(7, "id1", text),
			answer.post(7, "id1", text),
		]);
		expect(a).toBe(b);
		expect(posts()).toHaveLength(1);
		expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({ body: text });
	});

	it.each([
		["not in the list", { listed: false }, 404],
		["closed", { state: "closed" }, 409],
		["no write token", { token: undefined }, 503],
	])("refuses %s without publishing", async (_n, opts, status) => {
		const { answer, posts } = setup(opts);
		await expect(answer.post(7, "id", "x")).rejects.toMatchObject({ status });
		expect(posts()).toHaveLength(0);
	});
});
