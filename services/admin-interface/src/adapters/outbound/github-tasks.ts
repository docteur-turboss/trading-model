import { logger } from "@trading-model/runtime-http/logger";

const TASK_GROUPS = ["decide", "withClaude", "authorize", "paused"] as const;
type TaskGroup = (typeof TASK_GROUPS)[number];

interface DecisionOption {
	number: number;
	label: string;
	atout?: string;
	consequence?: string;
}

interface Task {
	number: number;
	title: string;
	url: string;
	/** Decisions only: the issue text, the options and the recommendation of the last comment addressed to the owner. */
	body?: string;
	options?: DecisionOption[];
	recommendation?: string;
	/** Pull requests only: what the owner still has to give. */
	missing?: string;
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
	body?: string | null;
	pull_request?: unknown;
	head?: { sha: string };
	requested_reviewers?: { login: string }[];
}

const OWNER = "docteur-turboss";
const OWNER_MENTION = `@${OWNER}`;
const HUMAN_LABEL = "merge-humain";
const BODY_LIMIT = 3000;

/**
 * Numbered options, the advantage / cost lines under each, and the recommendation sentence of an ADR comment.
 * The producer is the ADR step of the orchestrator's work prompt (`prompts/work.md`): a French comment starting with
 * `@docteur-turboss`, options "numérotées" with advantages, drawbacks and cost, then the recommendation.
 * Written by an agent, so best effort: free text gives no option and the owner answers freely.
 */
export function parseDecision(
	comment: string
): Pick<Task, "options" | "recommendation"> {
	const options: DecisionOption[] = [];
	let recommendation: string | undefined;
	for (const raw of comment.split("\n")) {
		const line = raw.replace(/\*\*/g, "").trim();
		const head = /^(\d+)[.)]\s+(.+)$/.exec(line);
		if (head && !raw.startsWith(" ")) {
			options.push({ number: Number(head[1]), label: head[2] });
			continue;
		}
		const last = options[options.length - 1];
		const text = line.replace(/^[-*]\s*/, "");
		if (last && /^(avantages?|atouts?)\b/i.test(text)) {
			last.atout = text;
		} else if (
			last &&
			/^(inconvénients?|implique|conséquences?|coût)\b/i.test(text)
		) {
			last.consequence = text;
		} else if (!recommendation && /recommand/i.test(text)) {
			recommendation = text;
		}
	}
	return { options, recommendation };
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

	async function lastOwnerComment(number: number): Promise<string> {
		const comments = (await list(`issues/${number}/comments?`)) as unknown as {
			body: string;
		}[];
		return (
			comments
				.reverse()
				.find((comment) => comment.body.startsWith(OWNER_MENTION))?.body ?? ""
		);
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
			if (group === "decide") {
				groups.decide.push({
					...toTask(issue),
					body: (issue.body ?? "").slice(0, BODY_LIMIT),
					...parseDecision(
						await lastOwnerComment(issue.number).catch((err: Error) => {
							// A card detail never hides the four groups: the decision stays, free answer.
							logger.warn("GitHub decision comments read failed", {
								issue: issue.number,
								reason: err.message,
							});
							return "";
						})
					),
				});
			} else if (group) {
				groups[group].push(toTask(issue));
			}
		}
		for (const pr of await list("pulls?state=open")) {
			const names = pr.labels.map((label) => label.name);
			if (!names.includes("agent:ready-to-merge")) {
				continue;
			}
			const sha = pr.head?.sha ?? "";
			// GitHub requests the code owner's review itself; a new commit dismissing it requests it again.
			if (pr.requested_reviewers?.some((user) => user.login === OWNER)) {
				groups.authorize.push({
					...toTask(pr),
					missing: "Revue et tests validés, il manque ton approbation",
				});
			} else if (
				!names.includes(HUMAN_LABEL) &&
				// A failed comment read hides only this PR, never the four groups.
				(
					await list(`issues/${pr.number}/comments?`).catch((err: Error) => {
						logger.warn("GitHub PR comments read failed", {
							pr: pr.number,
							reason: err.message,
						});
						return [];
					})
				).some(
					(comment) =>
						comment.body?.includes(`label \`${HUMAN_LABEL}\``) &&
						comment.body.includes(`(${sha.slice(0, 8)})`)
				)
			) {
				groups.authorize.push({
					...toTask(pr),
					missing: `Revue et tests validés, il manque le label ${HUMAN_LABEL}`,
				});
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
