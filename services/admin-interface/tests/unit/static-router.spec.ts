import type { AddressInfo } from "node:net";
import { createContext, runInContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import {
	CONTENT_SECURITY_POLICY,
	createStaticRouter,
	STATIC_FILES,
} from "../../src/adapters/inbound/static-router";

/** What a served file must not contain (but the outgoing link to this repository on GitHub): an absolute or protocol-relative address, or a secret. */
const FORBIDDEN =
	/(https?:)?\/\/(?!github\.com\/docteur-turboss\/)[\w.-]+\.\w|bearer\s+\S{8,}|(token|secret|password|api[_-]?key)\s*[:=]\s*["']?\S{8,}/i;

describe("served files hold no external resource and no secret", () => {
	it.each(Object.keys(STATIC_FILES).filter((p) => !p.startsWith("/fonts/")))(
		"%s is clean",
		(path) => {
			expect(STATIC_FILES[path].body).not.toMatch(FORBIDDEN);
		}
	);
	it("the CSP names no external origin", () => {
		expect(CONTENT_SECURITY_POLICY).not.toMatch(/https?:|\/\/|\*|unsafe-/);
	});
	it.each([
		'<link href="https://cdn.example.com/x.css">',
		'<script src="//cdn.example.com/x.js">',
		`const ${"tok"}en = "abcdef1234567890"`,
		`Authorization: ${"Bear"}er abcdefgh12345`,
	])("the check fails on %s", (body) => {
		expect(body).toMatch(FORBIDDEN);
	});
});

describe("shared layout", () => {
	it("links the six sections, four of them as tabs", () => {
		expect((STATIC_FILES["/"].body as string).match(/<a href=/g)).toHaveLength(
			10
		);
	});
	it("keeps the mockup values: 15/22 text, 14/500 menu, 15 px icons (16 px in tabs), 24 px margin", () => {
		const css = STATIC_FILES["/app.css"].body as string;
		expect(css).toContain("--text-size:15px");
		expect(css).toContain("font:400 var(--text-size)/22px");
		expect(css).toContain("font:500 14px/20px Commissioner");
		expect(css).toContain("svg{flex:none;width:15px;height:15px");
		expect(css).toContain(".tabs svg{width:16px;height:16px}");
		expect(css).toContain("main{padding:var(--gap-xl)}");
		expect(css).toContain(
			".count{margin-left:auto;font:400 14px/20px var(--font-mono)"
		);
		for (const c of ["#930013", "#ffdad7", "#151c24", "#080f16", "#8d919a"]) {
			expect(css).toContain(c);
		}
	});
	it("has no default-styled button or field", () => {
		const css = STATIC_FILES["/app.css"].body as string;
		expect(css).toMatch(/\nbutton\{[^}]*border:1px solid[^}]*background:/);
		expect(css).toMatch(
			/\ntextarea,input\{[^}]*border:1px solid[^}]*background:/
		);
	});
});

describe("fonts and icons", () => {
	it("serves every font the CSS asks for, and their licence, from this service", () => {
		const css = STATIC_FILES["/app.css"].body as string;
		const urls = [...css.matchAll(/url\((\/fonts\/[\w-]+\.woff2)\)/g)];
		expect(urls).toHaveLength(4);
		for (const [, url] of urls) {
			expect(
				Buffer.from(STATIC_FILES[url].body).subarray(0, 4).toString()
			).toBe("wOF2");
		}
		expect(STATIC_FILES["/fonts/LICENSE.txt"].body).toContain(
			"SIL Open Font License"
		);
		expect(STATIC_FILES["/fonts/LICENSE.txt"].body).toContain(
			"Material Symbols icons (Google): Apache License, Version 2.0"
		);
	});
	it("draws the Material Symbols icons and puts the counter on Tâches only", () => {
		const html = STATIC_FILES["/"].body as string;
		expect(html).toContain('viewBox="0 -960 960 960"');
		const css = STATIC_FILES["/app.css"].body as string;
		expect(css).toContain(
			".tag.crit{background:var(--error-container);color:var(--on-error-container);border-color:var(--error)}"
		);
		expect(css).toContain(
			"font:500 14px/18px Commissioner,system-ui,sans-serif}\n.tag.crit"
		);
		expect(html.match(/class="count" hidden/g)).toHaveLength(1);
		expect(html).toContain('<span>Tâches</span><span class="count"');
	});
	it("draws an icon per link and names the phone tab Infra", () => {
		const html = STATIC_FILES["/"].body as string;
		expect(html.match(/<a href="[^"]*"><svg/g)).toHaveLength(10);
		expect(html).toContain("<span>Infra</span>");
	});
});

/** Loads page scripts in one fake browser; `fire` triggers a document event (`visibilitychange`), `settle` waits for the fetches. */
const copied = jest.fn<(text: string) => Promise<void>>(async () => {});
const boot = async (
	files: string[],
	fetchFn: (url: string) => unknown,
	links: unknown[] = [],
	where = { pathname: "/", search: "" }
) => {
	const listeners: Record<string, Array<(e: unknown) => void>> = {};
	const time = { textContent: "" };
	const lbl = { textContent: "", className: "lbl" };
	const title = { textContent: "", className: "", innerHTML: "" };
	const count = { hidden: true, textContent: "" };
	const main = { innerHTML: "" };
	const logs = { textContent: "" };
	const dot = {
		attrs: {} as Record<string, string>,
		setAttribute(k: string, v: string) {
			this.attrs[k] = v;
		},
	};
	const updated = {
		hidden: true,
		querySelector: (sel: string) => (sel === ".lbl" ? lbl : time),
	};
	const document = {
		hidden: false,
		querySelectorAll: (sel: string) =>
			sel === ".sdot"
				? [dot]
				: sel === "nav a"
					? links
					: sel === ".count"
						? [count]
						: [],
		getElementById: (id: string) =>
			id === "title"
				? title
				: id === "main"
					? main
					: id === "logs"
						? logs
						: updated,
		addEventListener: (type: string, f: (e: unknown) => void) => {
			listeners[type] = [...(listeners[type] ?? []), f];
		},
		dispatchEvent: (e: { type: string } & Record<string, unknown>) => {
			for (const f of listeners[e.type] ?? []) {
				f(e);
			}
		},
	};
	const fetchSpy = jest.fn<(url: string) => unknown>(async (url) =>
		fetchFn(url)
	);
	const ctx = createContext({
		document,
		CustomEvent: class {
			constructor(
				public type: string,
				init: { detail: unknown }
			) {
				Object.assign(this, init);
			}
		},
		location: where,
		URLSearchParams,
		encodeURIComponent,
		fetch: fetchSpy,
		crypto,
		navigator: { clipboard: { writeText: copied } },
		JSON,
		setInterval: () => 0,
		Error,
		Date,
		Math,
		isNaN,
		Promise,
		String,
	});
	for (const file of files) {
		runInContext(STATIC_FILES[file].body as string, ctx);
	}
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	await settle();
	return {
		dot: dot.attrs,
		html: () => main.innerHTML,
		logs,
		lbl,
		time,
		title,
		count,
		updated,
		document,
		fetchSpy,
		settle,
		fire: (type: string) => {
			for (const f of listeners[type] ?? []) {
				f({});
			}
		},
	};
};

const answer = (body: unknown, ok = true) => ({
	ok,
	headers: { get: () => "Wed, 30 Dec 2026 12:34:00 GMT" },
	json: async () => body,
});

describe("update time", () => {
	const alerts = () => answer({ alerts: [] });
	it("titles the page with the menu label, not the tab's", async () => {
		const link = (text: string, menu: boolean) => ({
			pathname: "/",
			textContent: text,
			querySelector: () => ({ textContent: text }),
			setAttribute: () => undefined,
			closest: () => (menu ? {} : null),
		});
		const { title } = await boot(["/app.js"], alerts, [
			link("Infrastructure", true),
			link("Infra", false),
		]);
		expect(title.textContent).toBe("Infrastructure");
	});
	it("shows the time of the Date header of the answer", async () => {
		const { updated, time, lbl } = await boot(["/app.js"], alerts);
		expect(updated.hidden).toBe(false);
		expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
		expect(lbl.className).toBe("lbl");
	});
	it.each([
		["a network failure", () => Promise.reject(new Error("down"))],
		["a 500", () => answer({}, false)],
	])("says the update failed on %s", async (_name, fail) => {
		const { updated, lbl, time } = await boot(["/app.js"], fail);
		expect(updated.hidden).toBe(false);
		expect(lbl.textContent).toBe("Mise à jour impossible");
		expect(time.textContent).toBe("");
	});
	it("keeps the last data and marks them old after a cut", async () => {
		let down = false;
		const page = await boot(["/app.js", "/home.js"], (url) =>
			down
				? Promise.reject(new Error("down"))
				: url === "/api/alerts"
					? alerts()
					: answer({ configured: false })
		);
		down = true;
		page.fire("visibilitychange");
		await page.settle();
		expect(page.lbl.textContent).toContain("Connexion perdue");
		expect(page.lbl.className).toBe("");
		expect(page.time.textContent).toMatch(/^\d{2}:\d{2}$/);
		expect(page.html()).toContain("Aucun problème");
		expect(page.html()).toContain("Alertes de");
	});
	it("is grey and not 'up to date' when only the alerts fail", async () => {
		let bad = false;
		const page = await boot(["/app.js"], (url) =>
			url === "/api/alerts" && bad ? answer({}, false) : alerts()
		);
		bad = true;
		page.fire("visibilitychange");
		await page.settle();
		expect(page.lbl.textContent).toContain("Connexion perdue");
		expect(page.dot["data-s"]).toBe("unknown");
	});
	it("makes no call while the tab is in the background", async () => {
		const page = await boot(["/app.js"], alerts);
		const calls = page.fetchSpy.mock.calls.length;
		page.document.hidden = true;
		page.fire("visibilitychange");
		await page.settle();
		expect(page.fetchSpy.mock.calls.length).toBe(calls);
		page.document.hidden = false;
		page.fire("visibilitychange");
		expect(page.fetchSpy.mock.calls.length).toBeGreaterThan(calls);
	});
});

describe("Problème", () => {
	const x = {
		fingerprint: "f1",
		name: "ServiceDown",
		severity: "critical",
		service: "api-gateway",
		labels: {},
		startsAt: "2026-12-30T11:40:30Z",
		endsAt: "2026-12-30T11:50:00Z",
		text: {
			titre: "Un service ne répond plus",
			explication: "Plus de réponse.",
			solution: "Suivre <runbook>",
		},
	};
	const open = (
		firing: unknown[],
		ended: unknown[],
		svc = "api-gateway",
		etiquettes = "{}"
	) => {
		const urls: string[] = [];
		return boot(
			["/probleme.js"],
			(url) => {
				urls.push(url);
				return url === "/api/alerts"
					? answer({ alerts: firing })
					: url === "/api/alerts/history"
						? answer({ alerts: ended })
						: answer({ service: svc || null, lines: ["l1", "l2"] });
			},
			[],
			{
				pathname: "/probleme",
				search: `?alerte=ServiceDown&debut=2026-12-30T11:40:00Z&service=${svc}&etiquettes=${encodeURIComponent(etiquettes)}`,
			}
		).then((page) => ({ ...page, urls }));
	};
	it("a firing alert: three levels, solution escaped, logs by fingerprint, no button", async () => {
		const page = await open([x], []);
		const html = page.html();
		expect(html).toContain("Un service ne répond plus");
		expect(html).toContain("Toujours en cours");
		expect(html).toContain("Suivre &#60;runbook&#62;");
		expect(html).toContain("<details>");
		expect(html).not.toContain("<button");
		expect(html).not.toContain("Terminé");
		expect(page.urls).toContain("/api/alerts/f1/logs");
		expect(page.title.className).toBe("back");
		expect(page.title.innerHTML).toContain("Retour à l'accueil");
		expect(html).not.toContain("← Accueil");
	});
	it("same name and start on two services: the address picks its service", async () => {
		const other = { ...x, service: "scraper", fingerprint: "f2" };
		const page = await open([x, other], [], "scraper");
		expect(page.html()).toContain("scraper");
		expect(page.urls).toContain("/api/alerts/f2/logs");
	});
	it("a source in failure is named, and two sources have two pages", async () => {
		const edgar = { ...x, service: "", labels: { source: "edgar" } };
		const fred = { ...edgar, labels: { source: "fred" }, fingerprint: "f2" };
		const page = await open([edgar, fred], [], "", '{"source":"fred"}');
		expect(page.html()).toContain("source=fred");
		expect(page.html()).not.toContain("source=edgar");
		expect(page.urls).toContain("/api/alerts/f2/logs");
	});
	it("no service: says so instead of 'no log line'; the procedure is a GitHub link", async () => {
		const page = await open(
			[
				{
					...x,
					service: "",
					labels: {},
					text: { ...x.text, solution: "Suivre. (docs/a/b.md#c)" },
				},
			],
			[],
			""
		);
		expect(page.logs.textContent).toContain("aucun service : pas de logs");
		expect(page.html()).toContain(
			'href="https://github.com/docteur-turboss/trading-model/blob/main/docs/a/b.md#c"'
		);
	});
	it("an ended alert stays readable and says it is over", async () => {
		const page = await open([], [x]);
		expect(page.html()).toContain("<strong>Terminé</strong>");
		expect(page.html()).toContain("Fin : ");
		expect(page.urls[page.urls.length - 1]).toContain(
			"/api/alerts/ended/logs?name=ServiceDown"
		);
	});
	it("says so when the problem is unknown", async () => {
		expect((await open([], [])).html()).toContain("introuvable");
	});
});

describe("Tâches: answer form", () => {
	const tasks = {
		configured: true,
		stale: false,
		groups: {
			decide: [{ number: 7, title: "Choisir <x>", url: "u" }],
			withClaude: [],
			authorize: [],
			paused: [],
		},
	};
	/** A form of the page: its textarea, preview and status, and the events the script listens to. */
	const open = async (post: () => unknown) => {
		const page = await boot(
			["/app.js", "/taches.js"],
			(url) =>
				url === "/api/tasks"
					? answer(tasks)
					: url === "/api/alerts"
						? answer({ alerts: [] })
						: post(),
			[],
			{ pathname: "/taches", search: "" }
		);
		const el = (extra = {}) => ({ textContent: "", value: "", ...extra });
		const textarea = el();
		const preview = el();
		const status = el();
		const form: Record<string, unknown> = {
			dataset: { n: "7" },
			querySelector: (sel: string) =>
				sel === "textarea" ? textarea : sel === ".preview" ? preview : status,
		};
		const target = (extra = {}) => ({
			closest: (sel: string) => (sel.includes("form[") ? form : null),
			...extra,
		});
		const send = () => {
			const e = { type: "submit", target: target(), preventDefault: jest.fn() };
			page.document.dispatchEvent(e);
			return e;
		};
		return { page, textarea, preview, status, target, send };
	};
	it("a button fills the text, the preview is exactly that text, the send posts it with one id", async () => {
		const posts: { id: string; text: string }[] = [];
		const f = await open(() => answer({ url: "c" }));
		f.page.fetchSpy.mockImplementation(async (url: string, init?: any) => {
			if (init) {
				posts.push(JSON.parse(init.body));
			}
			return url === "/api/tasks"
				? answer(tasks)
				: url === "/api/alerts"
					? answer({ alerts: [] })
					: answer({ url: "c" });
		});
		expect(f.page.html()).toContain("Choisir &#60;x&#62;");
		const button = {
			dataset: { opt: "Option 2" },
			closest: (sel: string) =>
				sel === "[data-opt]"
					? button
					: sel === "[data-copy]"
						? null
						: {
								dataset: { n: "7" },
								querySelector: (s: string) =>
									s === "textarea"
										? f.textarea
										: s === ".preview"
											? f.preview
											: f.status,
							},
		};
		f.page.document.dispatchEvent({ type: "click", target: button });
		expect(f.preview.textContent).toBe("Option 2");
		expect(f.textarea.value).toBe("Option 2");
		expect(f.send().preventDefault).toHaveBeenCalled();
		await f.page.settle();
		expect(posts).toHaveLength(1);
		expect(posts[0].text).toBe("Option 2");
		expect(f.status.textContent).toBe("Publié.");
		expect(f.preview.textContent).toBe("");
	});
	it("a decision shows its issue, options, recommendation; the copy button copies the context; paused is folded", async () => {
		tasks.groups.decide[0] = {
			...tasks.groups.decide[0],
			body: "Texte <i>",
			options: [{ number: 1, label: "Garder", atout: "Atout: simple" }],
			recommendation: "Je recommande 1",
		} as never;
		tasks.groups.paused = [{ number: 8, title: "Attente", url: "u" }] as never;
		const f = await open(() => answer({}));
		const html = f.page.html();
		expect(html).toContain("Texte &#60;i&#62;");
		expect(html).toContain("1. Garder");
		expect(html).toContain("Atout: simple");
		expect(html).toContain("Je recommande 1");
		expect(html).toContain("<details><summary>En pause (1)");
		f.page.document.dispatchEvent({
			type: "click",
			target: {
				closest: (s: string) =>
					s === "[data-copy]" ? { dataset: { copy: "7" } } : null,
			},
		});
		expect(copied).toHaveBeenCalledWith(
			expect.stringContaining("Issue #7 Choisir <x>")
		);
		tasks.groups.paused = [];
	});
	it("a decision without structured options offers the free answer only", async () => {
		tasks.groups.decide[0] = {
			...tasks.groups.decide[0],
			options: [],
		} as never;
		const post = jest.fn<() => unknown>(() => answer({}));
		const f = await open(post);
		expect(f.page.html()).toContain(
			"Pas d'options structurées : réponse libre."
		);
		expect(f.page.html()).not.toContain("data-opt=");
		f.textarea.value = "Ma réponse";
		expect(f.send().preventDefault).toHaveBeenCalled();
		await f.page.settle();
		expect(post).toHaveBeenCalledTimes(1);
	});
	it("says why the send failed and keeps the text", async () => {
		const f = await open(() => ({
			ok: false,
			json: async () => ({ error: "issue closed" }),
		}));
		f.textarea.value = "oui";
		f.send();
		await f.page.settle();
		expect(f.status.textContent).toBe("Échec : issue closed");
		expect(f.textarea.value).toBe("oui");
	});
});

describe("counter of Tâches", () => {
	const groups = (n: number) => ({
		decide: new Array(n).fill({ number: 1, title: "t" }),
		withClaude: [{ number: 2, title: "t" }],
		authorize: [],
		paused: [{ number: 3, title: "t" }],
	});
	const run = (tasks: () => unknown) =>
		boot(["/app.js"], (url) =>
			url === "/api/alerts" ? answer({ alerts: [] }) : tasks()
		);
	it("counts what waits for the owner, not the paused", async () => {
		const { count } = await run(() =>
			answer({ configured: true, groups: groups(2) })
		);
		expect(count.textContent).toBe("(3)");
		expect(count.hidden).toBe(false);
	});
	it.each([
		["GitHub is down", () => Promise.reject(new Error("down"))],
		["GitHub is not configured", () => answer({ configured: false })],
		[
			"the list is old",
			() => answer({ configured: true, stale: true, groups: groups(2) }),
		],
	])("shows no number when %s", async (_name, tasks) => {
		const { count } = await run(tasks);
		expect(count.hidden).toBe(true);
		expect(count.textContent).toBe("");
	});
});

describe("state dot and Accueil", () => {
	const alert = (severity: string) => ({
		name: "ModelReplayFailing",
		severity,
		summary: "<b>x</b>",
		startsAt: "2026-12-30T11:40:00Z",
	});
	const tasks = {
		configured: true,
		stale: false,
		fetchedAt: "2026-12-30T12:00:00Z",
		groups: {
			decide: [{ number: 5113, title: "Durée" }],
			withClaude: [],
			authorize: [],
			paused: [],
		},
	};
	/** Runs both page scripts against fake `/api/alerts` and `/api/tasks` answers. */
	const run = (
		alerts: () => unknown,
		tasksAnswer: () => unknown = () => answer(tasks)
	) =>
		boot(["/app.js", "/home.js"], (url) =>
			url === "/api/alerts" ? alerts() : tasksAnswer()
		);
	it("sits before the name in the menu and the phone header", () => {
		expect(
			(STATIC_FILES["/"].body as string).match(
				/<span class="sdot"[^>]*><\/span>Sentinelle/g
			)
		).toHaveLength(2);
	});
	it.each([
		["critical", [alert("warning"), alert("critical")]],
		["warning", [alert("warning")]],
		["ok", []],
	])("is %s, in words too", async (state, alerts) => {
		const { dot } = await run(() => answer({ alerts }));
		expect(dot["data-s"]).toBe(state);
		expect(dot["aria-label"]).toBe(dot.title);
	});
	it("is grey, never green, when the alerts do not answer", async () => {
		const { dot } = await run(() => answer({}, false));
		expect(dot["data-s"]).toBe("unknown");
		expect(dot["aria-label"]).toContain("ne répondent pas");
	});
	it("lists problems, then what is left, then the summary, escaped", async () => {
		const page = await run(() => answer({ alerts: [alert("critical")] }));
		const html = page.html();
		expect(html.indexOf("Problèmes")).toBeLessThan(html.indexOf("À faire"));
		expect(html.indexOf("À faire")).toBeLessThan(html.indexOf('class="sum"'));
		expect(html).toContain("&#60;b&#62;x");
		expect(html).toContain(
			'href="/probleme?alerte=ModelReplayFailing&debut=2026-12-30T11%3A40%3A00Z&service=&etiquettes=%7B%7D"'
		);
		expect(html).toContain("1 décision à trancher");
		expect(html).toContain('href="/taches"');
		expect(html).toContain("1 problème · 1 à faire");
	});
	it("says clearly there is no problem, with the time of the check", async () => {
		const html = (
			await run(
				() => answer({ alerts: [] }),
				() => answer({ configured: false })
			)
		).html();
		expect(html).toMatch(
			/Aucun problème\. Dernière vérification à <time>\d{2}:\d{2}/
		);
		expect(html).toContain("Tâches non configurées");
	});
	it("flags every unreachable source instead of hiding it", async () => {
		const html = (
			await run(
				() => answer({}, false),
				() => answer({}, false)
			)
		).html();
		expect(html).toContain("Alertmanager injoignable");
		expect(html).toContain("GitHub injoignable");
		expect(html).not.toContain("Aucun problème");
	});
});

describe("static router", () => {
	let base: string;
	let server: ReturnType<ReturnType<typeof express>["listen"]>;

	beforeAll(async () => {
		server = express().use(createStaticRouter()).listen(0);
		await new Promise((resolve) => server.once("listening", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(() => {
		server.close();
	});

	it.each(Object.keys(STATIC_FILES))("serves %s", async (path) => {
		const res = await fetch(base + path);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-security-policy")).toBe(
			CONTENT_SECURITY_POLICY
		);
	});

	it("falls through on an unknown path", async () => {
		expect((await fetch(`${base}/nope`)).status).toBe(404);
	});
});
