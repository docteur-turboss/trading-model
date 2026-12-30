/** Sections of the shared layout, in the order of the mockups (docs/design/admin-interface). */
export const SECTIONS = [
	{ path: "/", label: "Accueil", tab: true },
	{ path: "/taches", label: "Tâches", tab: false },
	{ path: "/portefeuille", label: "Portefeuille", tab: true },
	{ path: "/infrastructure", label: "Infrastructure", tab: true },
	{ path: "/risque", label: "Risque", tab: true },
	{ path: "/journal", label: "Journal", tab: false },
];

const link = (section: (typeof SECTIONS)[number]) =>
	`<li><a href="${section.path}">${section.label}</a></li>`;

/** The shell of every page: side menu on a computer, four tabs on a phone, mode badge, update time. */
export const PAGE_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sentinelle</title><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head><body><nav class="menu" aria-label="Navigation principale"><strong>Sentinelle</strong><ul>${SECTIONS.map(link).join("")}</ul></nav><header><span class="badge">Simulation</span><span id="updated" hidden>Mis à jour à <time></time></span></header><main id="main"></main><nav class="tabs" aria-label="Onglets"><ul>${SECTIONS.filter(
	(section) => section.tab
)
	.map(link)
	.join("")}</ul></nav></body></html>`;

/** Design tokens of design-system.md as CSS variables; green, orange and red are for states only. */
export const PAGE_CSS = `:root{--bg:#0d141c;--surface:#192028;--surface-high:#242b33;--text:#dce3ee;--text-2:#c3c6d1;--line:#43474f;--primary:#a7c8ff;--ok:#4ae176;--warn:#ffb95f;--error:#ffb3ad;--gap-xs:4px;--gap-sm:8px;--gap-md:12px;--gap-lg:16px;--gap-xl:24px;--radius:6px;--radius-sm:4px;--text-size:14px;--menu-width:224px;--tabs-height:56px}
@media (max-width:899px){:root{--text-size:15px}}
body{margin:0;background:var(--bg);color:var(--text);font:400 var(--text-size)/1.5 system-ui,sans-serif}
a{color:var(--text-2);text-decoration:none;border-radius:var(--radius-sm)}
a:hover{color:var(--text)}
a:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
a[aria-current=page]{color:var(--text);background:var(--surface-high)}
ul{list-style:none;margin:0;padding:0}
header{display:flex;align-items:center;gap:var(--gap-lg);padding:var(--gap-md) var(--gap-lg);border-bottom:1px solid var(--line)}
.badge{border:1px solid var(--line);border-radius:var(--radius-sm);padding:var(--gap-xs) var(--gap-sm);font-weight:500}
time{font-variant-numeric:tabular-nums}
main{padding:var(--gap-lg)}
.menu a,.tabs a{display:block;min-height:44px;box-sizing:border-box;padding:var(--gap-sm) var(--gap-md);line-height:28px}
.menu{display:none;position:fixed;inset:0 auto 0 0;width:var(--menu-width);box-sizing:border-box;padding:var(--gap-xl) var(--gap-lg);border-right:1px solid var(--line)}
.menu strong{display:block;margin-bottom:var(--gap-xl)}
.tabs{position:fixed;inset:auto 0 0;background:var(--bg);border-top:1px solid var(--line)}
.tabs ul{display:grid;grid-template-columns:repeat(4,1fr);text-align:center}
.tabs a{min-height:var(--tabs-height)}
body{padding-bottom:var(--tabs-height)}
@media (min-width:900px){.menu{display:block}.tabs{display:none}body{padding:0 0 0 var(--menu-width)}}`;

/** Marks the current section, and shows the time of the last answer (its `Date` header) or that the update failed. */
export const PAGE_JS = `for(const a of document.querySelectorAll("nav a"))if(a.pathname===location.pathname)a.setAttribute("aria-current","page");
const u=document.getElementById("updated");
fetch("/api/tasks").then((r)=>{const d=new Date(r.headers.get("date"));if(!r.ok||isNaN(d))throw new Error("no answer");u.querySelector("time").textContent=d.toLocaleTimeString("fr-FR",{hour:"2-digit",minute:"2-digit"})}).catch(()=>{u.textContent="Mise à jour impossible"}).finally(()=>{u.hidden=false});`;
