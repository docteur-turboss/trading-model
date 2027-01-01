/** Why an answer was not published; `status` is the HTTP answer of the route. */
export class AnswerError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
	}
}

/**
 * Publishes the owner's answer as a comment of an open issue of the task list, with the limited token.
 * `text` goes out byte for byte. One `id` (made by the page per form) publishes once: a second send
 * returns the first result, and a failed send forgets the `id` so a retry can go.
 */
export function createGithubAnswer(opts: {
	token: string | undefined;
	repository: string;
	isListed: (number: number) => Promise<boolean>;
	fetchFn?: typeof fetch;
}): { post(number: number, id: string, text: string): Promise<string> } {
	const { token, repository, isListed, fetchFn = fetch } = opts;
	const sent = new Map<string, Promise<string>>();

	async function github(path: string, init?: RequestInit) {
		const res = await fetchFn(
			`https://api.github.com/repos/${repository}/issues/${path}`,
			{
				...init,
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/vnd.github+json",
				},
			}
		);
		if (!res.ok) {
			throw new AnswerError(502, `GitHub answered ${res.status}`);
		}
		return (await res.json()) as { state?: string; html_url?: string };
	}

	async function publish(number: number, text: string) {
		// The task list is cached: the issue itself says whether it is still open.
		if (!(await isListed(number))) {
			throw new AnswerError(404, "issue not in the task list");
		}
		if ((await github(String(number))).state !== "open") {
			throw new AnswerError(409, "issue closed");
		}
		const comment = await github(`${number}/comments`, {
			method: "POST",
			body: JSON.stringify({ body: text }),
		});
		return comment.html_url ?? "";
	}

	return {
		post(number, id, text) {
			if (!token) {
				return Promise.reject(new AnswerError(503, "no write token"));
			}
			const key = `${number}:${id}`;
			let done = sent.get(key);
			if (!done) {
				done = publish(number, text);
				sent.set(key, done);
				done.catch(() => sent.delete(key));
			}
			return done;
		},
	};
}
