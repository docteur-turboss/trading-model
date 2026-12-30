import type { AddressInfo } from "node:net";
import { createContext, runInContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import {
	CONTENT_SECURITY_POLICY,
	createStaticRouter,
	STATIC_FILES,
} from "../../src/adapters/inbound/static-router";

/** What a served file must not contain: an absolute or protocol-relative address, or a secret. */
const FORBIDDEN =
	/(https?:)?\/\/[\w.-]+\.\w|bearer\s+\S{8,}|(token|secret|password|api[_-]?key)\s*[:=]\s*["']?\S{8,}/i;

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
	it("keeps text at 14 px, 15 px on a phone", () => {
		const css = STATIC_FILES["/app.css"].body;
		expect(css).toContain("--text-size:14px");
		expect(css).toContain("(max-width:899px){:root{--text-size:15px}");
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
	});
	it("draws an icon per link and names the phone tab Infra", () => {
		const html = STATIC_FILES["/"].body as string;
		expect(html.match(/<a href="[^"]*"><svg/g)).toHaveLength(10);
		expect(html).toContain("<span>Infra</span>");
	});
});

/** Loads page scripts in one fake browser; `fire` triggers a document event (`visibilitychange`), `settle` waits for the fetches. */
const boot = async (
	files: string[],
	fetchFn: (url: string) => unknown,
	links: unknown[] = []
) => {
	const listeners: Record<string, Array<(e: unknown) => void>> = {};
	const time = { textContent: "" };
	const lbl = { textContent: "", className: "lbl" };
	const title = { textContent: "" };
	const main = { innerHTML: "" };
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
			sel === ".sdot" ? [dot] : sel === "nav a" ? links : [],
		getElementById: (id: string) =>
			id === "title" ? title : id === "main" ? main : updated,
		addEventListener: (type: string, f: (e: unknown) => void) => {
			listeners[type] = [...(listeners[type] ?? []), f];
		},
		dispatchEvent: (e: { type: string }) => {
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
		location: { pathname: "/" },
		fetch: fetchSpy,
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
		lbl,
		time,
		title,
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
		expect(html).toContain('href="/infrastructure"');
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
