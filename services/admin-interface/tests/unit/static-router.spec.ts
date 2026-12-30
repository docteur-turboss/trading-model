import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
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

describe("update time", () => {
	/** Runs the page script with a fake fetch; returns the #updated element once settled. */
	const run = async (answer: () => Promise<unknown>, links: unknown[] = []) => {
		const time = { textContent: "" };
		const title = { textContent: "" };
		const updated = {
			textContent: "",
			hidden: true,
			querySelector: () => time,
		};
		runInNewContext(STATIC_FILES["/app.js"].body as string, {
			document: {
				querySelectorAll: () => links,
				getElementById: (id: string) => (id === "title" ? title : updated),
			},
			location: { pathname: "/" },
			fetch: answer,
			Error,
			Date,
			isNaN,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		return { updated, time, title };
	};
	it("titles the page with the menu label, not the tab's", async () => {
		const link = (text: string, menu: boolean) => ({
			pathname: "/",
			textContent: text,
			setAttribute: () => undefined,
			closest: () => (menu ? {} : null),
		});
		const { title } = await run(
			async () => Promise.reject(new Error("x")),
			[link("Infrastructure", true), link("Infra", false)]
		);
		expect(title.textContent).toBe("Infrastructure");
	});
	it("shows the time of the Date header of the answer", async () => {
		const { updated, time } = await run(async () => ({
			ok: true,
			headers: { get: () => "Wed, 30 Dec 2026 12:34:00 GMT" },
		}));
		expect(updated.hidden).toBe(false);
		expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
	});
	it.each([
		["a network failure", async () => Promise.reject(new Error("down"))],
		["a 500", async () => ({ ok: false, headers: { get: () => null } })],
	])("says the update failed on %s", async (_name, answer) => {
		const { updated } = await run(answer);
		expect(updated.hidden).toBe(false);
		expect(updated.textContent).toBe("Mise à jour impossible");
	});
});

describe("state dot and Accueil", () => {
	const answer = (body: unknown, ok = true) => ({
		ok,
		headers: { get: () => "Wed, 30 Dec 2026 12:34:00 GMT" },
		json: async () => body,
	});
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
	/** Runs a page script against fake `/api/alerts` and `/api/tasks` answers. */
	const run = async (
		file: string,
		alerts: () => unknown,
		tasksAnswer = () => answer(tasks)
	) => {
		const dot = {
			attrs: {} as Record<string, string>,
			setAttribute(k: string, v: string) {
				this.attrs[k] = v;
			},
		};
		const main = { innerHTML: "" };
		runInNewContext(STATIC_FILES[file].body as string, {
			document: {
				querySelectorAll: (sel: string) => (sel === ".sdot" ? [dot] : []),
				getElementById: (id: string) =>
					id === "main" ? main : { querySelector: () => ({}) },
			},
			location: { pathname: "/" },
			fetch: async (url: string) =>
				url === "/api/alerts" ? alerts() : tasksAnswer(),
			Error,
			Date,
			isNaN,
			Promise,
			String,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		return { dot: dot.attrs, html: main.innerHTML };
	};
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
		const { dot } = await run("/app.js", () => answer({ alerts }));
		expect(dot["data-s"]).toBe(state);
		expect(dot["aria-label"]).toBe(dot.title);
	});
	it("is grey, never green, when the alerts do not answer", async () => {
		const { dot } = await run("/app.js", () => answer({}, false));
		expect(dot["data-s"]).toBe("unknown");
		expect(dot["aria-label"]).toContain("ne répondent pas");
	});
	it("lists problems, then what is left, then the summary, escaped", async () => {
		const { html } = await run("/home.js", () =>
			answer({ alerts: [alert("critical")] })
		);
		expect(html.indexOf("Problèmes")).toBeLessThan(html.indexOf("À faire"));
		expect(html.indexOf("À faire")).toBeLessThan(html.indexOf('class="sum"'));
		expect(html).toContain("&#60;b&#62;x");
		expect(html).toContain('href="/infrastructure"');
		expect(html).toContain("1 décision à trancher");
		expect(html).toContain('href="/taches"');
		expect(html).toContain("1 problème · 1 à faire");
	});
	it("says clearly there is no problem, with the time of the check", async () => {
		const { html } = await run(
			"/home.js",
			() => answer({ alerts: [] }),
			() => answer({ configured: false })
		);
		expect(html).toMatch(
			/Aucun problème\. Dernière vérification à <time>\d{2}:\d{2}/
		);
		expect(html).toContain("Tâches non configurées");
	});
	it("flags every unreachable source instead of hiding it", async () => {
		const { html } = await run(
			"/home.js",
			() => answer({}, false),
			() => answer({}, false)
		);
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
