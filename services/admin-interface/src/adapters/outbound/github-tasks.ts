import { logger } from "@trading-model/runtime-http/logger";

const TASK_GROUPS = [
	"decide",
	"withClaude",
	"authorize",
	"paused",
] as const;
type TaskGroup = (typeof TASK_GROUPS)[number];

interface Task {
	number: number;
	title: string;
	url: string;
}

export type TasksResult =
	| { configured: false }
	| {
			configured: true;
			total: number;
			groups: Record<TaskGroup, Task[]>;
			/** ISO time of the GitHub read this list comes from. */
			fetchedAt: string;
			/** True when GitHub was unreachable and this is the last known list. */
			stale: boolean;
	  };

interface GithubItem {
	number: number;
	title: string;
	html_url: string;
	labels: { name: string }[];
	pull_request?: unknown;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** One open issue goes in one group; a pause label wins over a decision, a decision over Claude's work. */
function groupOf(labels: string[]): TaskGroup | undefined {
	const has = (name: string) => labels.includes(name);
	if (
		has("en-attente") ||
		has("reporté") ||
		labels.some((label) => label.startsWith("bloqué:"))
	) {
		return "paused";
	}
	if (has("manuel") || has("agent:awaiting-admin")) {
		return "decide";
	}
	return has("agent") ? "withClaude" : undefined;
}

/**
 * What waits for the owner, read from GitHub (read-only token, repository issues and pull requests),
 * cached `ttlMs`. Without a token: `{ configured: false }`. GitHub down: the last list, `stale`.
 */
export function createGithubTasks(opts: {
	token: string | undefined;
	repository: string;
	ttlMs: number;
	fetchFn?: typeof fetch;
	now?: () => number;
}): { get(): Promise<TasksResult> } {
	const { token, repository, ttlMs, fetchFn = fetch, now = Date.now } = opts;
	let cached:
		| { at: number; result: TasksResult & { configured: true } }
		| undefined;

	async function list(path: string): Promise<GithubItem[]> {
		const items: GithubItem[] = [];
		for (let page = 1; page <= MAX_PAGES; page++) {
			const res = await fetchFn(
				`https://api.github.com/repos/${repository}/${path}&per_page=${PAGE_SIZE}&page=${page}`,
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/vnd.github+json",
					},
				}
			);
			if (!res.ok) {
				throw new Error(`GitHub answered ${res.status}`);
			}
			const batch = (await res.json()) as GithubItem[];
			items.push(...batch);
			if (batch.length < PAGE_SIZE) {
				break;
			}
		}
		return items;
	}

	async function load(): Promise<TasksResult & { configured: true }> {
		const groups: Record<TaskGroup, Task[]> = {
			decide: [],
			withClaude: [],
			authorize: [],
			paused: [],
		};
		const toTask = (item: GithubItem): Task => ({
			number: item.number,
			title: item.title,
			url: item.html_url,
		});
		for (const issue of await list("issues?state=open")) {
			if (issue.pull_request) {
				continue;
			}
			const group = groupOf(issue.labels.map((label) => label.name));
			if (group) {
				groups[group].push(toTask(issue));
			}
		}
		for (const pr of await list("issues?state=open&labels=merge-humain")) {
			if (pr.pull_request) {
				groups.authorize.push(toTask(pr));
			}
		}
		const total = TASK_GROUPS.reduce(
			(sum, group) => sum + groups[group].length,
			0
		);
		return {
			configured: true,
			total,
			groups,
			fetchedAt: new Date(now()).toISOString(),
			stale: false,
		};
	}

	return {
		async get() {
			if (!token) {
				return { configured: false };
			}
			if (cached && now() - cached.at < ttlMs) {
				return cached.result;
			}
			try {
				const result = await load();
				cached = { at: now(), result };
				return result;
			} catch (err) {
				// Only the message: the request (and its Authorization header) is never logged.
				logger.warn("GitHub tasks read failed", {
					reason: (err as Error).message,
				});
				if (cached) {
					return { ...cached.result, stale: true };
				}
				throw err;
			}
		},
	};
}
