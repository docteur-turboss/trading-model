/** Product name, written once: the page title, the menu and the phone header read it from here. */
const PRODUCT_NAME = "Sentinelle";

/** Sections of the shared layout, in the order of the mockups (docs/design/admin-interface); `icon` is the Material Symbols Outlined path of the same name (Apache 2.0, viewBox 0 -960 960 960), `short` the phone tab label. */
export const SECTIONS = [
	{
		path: "/",
		label: "Accueil",
		tab: true,
		icon: "M240-200h120v-240h240v240h120v-360L480-740 240-560v360Zm-80 80v-480l320-240 320 240v480H520v-240h-80v240H160Zm320-350Z",
	},
	{
		path: "/taches",
		label: "Tâches",
		tab: false,
		icon: "M222-200 80-342l56-56 85 85 170-170 56 57-225 226Zm0-320L80-662l56-56 85 85 170-170 56 57-225 226Zm298 240v-80h360v80H520Zm0-320v-80h360v80H520Z",
	},
	{
		path: "/portefeuille",
		label: "Portefeuille",
		tab: true,
		icon: "M200-200v-560 560Zm0 80q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h560q33 0 56.5 23.5T840-760v100h-80v-100H200v560h560v-100h80v100q0 33-23.5 56.5T760-120H200Zm320-160q-33 0-56.5-23.5T440-360v-240q0-33 23.5-56.5T520-680h280q33 0 56.5 23.5T880-600v240q0 33-23.5 56.5T800-280H520Zm280-80v-240H520v240h280Zm-160-60q25 0 42.5-17.5T700-480q0-25-17.5-42.5T640-540q-25 0-42.5 17.5T580-480q0 25 17.5 42.5T640-420Z",
	},
	{
		path: "/infrastructure",
		label: "Infrastructure",
		short: "Infra",
		tab: true,
		icon: "M380 -480a100 100 0 1 0 200 0a100 100 0 1 0 -200 0ZM400 -820a80 80 0 1 0 160 0a80 80 0 1 0 -160 0ZM460 -580L460 -760L500 -760L500 -580ZM723 -585a80 80 0 1 0 160 0a80 80 0 1 0 -160 0ZM569 -530L740 -586L752 -548L581 -492ZM600 -205a80 80 0 1 0 160 0a80 80 0 1 0 -160 0ZM555 -411L661 -265L628 -242L523 -387ZM200 -205a80 80 0 1 0 160 0a80 80 0 1 0 -160 0ZM437 -387L332 -242L299 -265L405 -411ZM77 -585a80 80 0 1 0 160 0a80 80 0 1 0 -160 0ZM379 -492L208 -548L220 -586L391 -530Z",
	},
	{
		path: "/risque",
		label: "Risque",
		tab: true,
		icon: "M480-80q-139-35-229.5-159.5T160-516v-244l320-120 320 120v244q0 152-90.5 276.5T480-80Zm0-84q104-33 172-132t68-220v-189l-240-90-240 90v189q0 121 68 220t172 132Zm0-316Z",
	},
	{
		path: "/journal",
		label: "Journal",
		tab: false,
		icon: "M240-80q-50 0-85-35t-35-85v-120h120v-560l60 60 60-60 60 60 60-60 60 60 60-60 60 60 60-60v680q0 50-35 85t-85 35H240Zm480-80q17 0 28.5-11.5T760-200v-560H320v440h360v120q0 17 11.5 28.5T720-160ZM360-600v-80h240v80H360Zm0 120v-80h240v80H360Zm320-120q-17 0-28.5-11.5T640-640q0-17 11.5-28.5T680-680q17 0 28.5 11.5T720-640q0 17-11.5 28.5T680-600Zm0 120q-17 0-28.5-11.5T640-520q0-17 11.5-28.5T680-560q17 0 28.5 11.5T720-520q0 17-11.5 28.5T680-480ZM240-160h360v-80H200v40q0 17 11.5 28.5T240-160Zm-40 0v-80 80Z",
	},
];

/** Stable address of one problem, usable in a notification: its name and its start (the history keeps no fingerprint). */
export const PROBLEM_PATH = "/probleme";

const FLASK =
	"M200-120q-51 0-72.5-45.5T138-250l222-270v-240h-40q-17 0-28.5-11.5T280-800q0-17 11.5-28.5T320-840h320q17 0 28.5 11.5T680-800q0 17-11.5 28.5T640-760h-40v240l222 270q32 39 10.5 84.5T760-120H200Zm80-120h400L544-400H416L280-240Zm-80 40h560L520-492v-268h-80v268L200-200Zm280-280Z";
/** `arrow_back`, for a page that puts a back link in place of its title. */
const BACK = "M313-440l224 224-57 56-320-320 320-320 57 56-224 224h487v80H313Z";
const drawIcon = (path: string) =>
	`<svg viewBox="0 -960 960 960" aria-hidden="true"><path d="${path}"/></svg>`;

/** State dot before the product name: `app.js` sets its colour and its words from the alerts. */
const STATE_DOT =
	'<span class="sdot" role="img" data-s="unknown" aria-label="État inconnu" title="État inconnu"></span>';

const link = (section: (typeof SECTIONS)[number], tab = false) =>
	`<li><a href="${section.path}">${drawIcon(section.icon)}<span>${tab ? (section.short ?? section.label) : section.label}</span>${!tab && section.path === "/taches" ? '<span class="count" hidden></span>' : ""}</a></li>`;

/** The shell of every page: side menu on a computer, four tabs on a phone, title, mode badge, update time. */
export const PAGE_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${PRODUCT_NAME}</title><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script><script src="/home.js" defer></script><script src="/probleme.js" defer></script><script src="/taches.js" defer></script></head><body><nav class="menu" aria-label="Navigation principale"><strong>${STATE_DOT}${PRODUCT_NAME}</strong><ul>${SECTIONS.map((section) => link(section)).join("")}</ul></nav><header><h1 id="title"></h1><span class="brand">${STATE_DOT}${PRODUCT_NAME}</span><div class="status"><span class="badge">${drawIcon(FLASK)}Simulation</span><span id="updated" hidden><i class="dot"></i><span class="lbl">Mis à jour à </span><time></time></span></div></header><main id="main"></main><nav class="tabs" aria-label="Onglets"><ul>${SECTIONS.filter(
	(section) => section.tab
)
	.map((section) => link(section, true))
	.join("")}</ul></nav></body></html>`;

/** Design tokens of design-system.md as CSS variables; green, orange and red are for states only. */
export const PAGE_CSS = `@font-face{font-family:"Red Hat Display";font-weight:600;font-display:swap;src:url(/fonts/red-hat-display-600.woff2) format("woff2")}
@font-face{font-family:"Commissioner";font-weight:400;font-display:swap;src:url(/fonts/commissioner-400.woff2) format("woff2")}
@font-face{font-family:"Commissioner";font-weight:500;font-display:swap;src:url(/fonts/commissioner-500.woff2) format("woff2")}
@font-face{font-family:"Red Hat Mono";font-weight:400;font-display:swap;src:url(/fonts/red-hat-mono-400.woff2) format("woff2")}
:root{--font-display:"Red Hat Display",system-ui,sans-serif;--font-mono:"Red Hat Mono",ui-monospace,monospace;--bg:#0d141c;--surface:#192028;--surface-high:#242b33;--text:#dce3ee;--text-2:#c3c6d1;--line:#43474f;--primary:#a7c8ff;--ok:#4ae176;--warn:#ffb95f;--error:#ffb3ad;--gap-xs:4px;--gap-sm:8px;--gap-md:12px;--gap-lg:16px;--gap-xl:24px;--radius:6px;--radius-sm:4px;--text-size:15px;--on-primary:#003060;--error-container:#930013;--warn-container:#653e00;--on-warn-container:#ffddb8;--on-error-container:#ffdad7;--surface-low:#151c24;--surface-lowest:#080f16;--outline:#8d919a;--menu-width:224px;--tabs-height:56px}
body{margin:0;background:var(--bg);color:var(--text);font:400 var(--text-size)/22px Commissioner,system-ui,sans-serif}
a{color:var(--text-2);text-decoration:none;border-radius:var(--radius-sm)}
a:hover{color:var(--text)}
a:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
pre{overflow:auto;font:400 var(--text-size) var(--font-mono)}
.old{color:var(--text-2)}
a[aria-current=page]{color:var(--text);background:var(--surface-high)}
svg{flex:none;width:15px;height:15px;fill:currentColor}
.tabs svg{width:16px;height:16px}
ul{list-style:none;margin:0;padding:0}
header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--gap-sm) var(--gap-md);padding:var(--gap-md) var(--gap-lg);border-bottom:1px solid var(--line)}
h1,.brand,.menu strong{margin:0;font:600 16px/22px var(--font-display)}
h1{display:none}
.lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
#updated[hidden]{display:none}
.status,.badge,#updated{display:flex;align-items:center;gap:var(--gap-sm)}
.status{flex-wrap:wrap;gap:var(--gap-md)}
.badge{border:1px solid var(--line);border-radius:var(--radius-sm);padding:var(--gap-xs) var(--gap-sm);background:var(--surface);font:500 14px/18px Commissioner,system-ui,sans-serif}
.sdot{display:inline-block;width:10px;height:10px;margin-right:var(--gap-sm);border-radius:50%;background:var(--outline)}
.sdot[data-s=critical]{background:var(--error)}
.sdot[data-s=warning]{background:var(--warn)}
.sdot[data-s=ok]{background:var(--ok)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--warn)}
main h2{margin:var(--gap-xl) 0 var(--gap-sm);font:600 16px/22px var(--font-display);color:var(--text-2)}
main li a{display:flex;flex-wrap:wrap;align-items:center;gap:var(--gap-xs) var(--gap-md);padding:var(--gap-sm) 0;border-bottom:1px solid var(--line)}
.tag{padding:var(--gap-xs) var(--gap-sm);border:1px solid;border-radius:var(--radius-sm);font:500 14px/18px Commissioner,system-ui,sans-serif}
.tag.crit{background:var(--error-container);color:var(--on-error-container);border-color:var(--error)}
.tag.warn{background:var(--warn-container);color:var(--on-warn-container);border-color:var(--warn)}
.big{margin:var(--gap-lg) 0 var(--gap-sm);font:600 28px/36px var(--font-display);color:var(--text);overflow-wrap:anywhere}
.cols{display:grid;gap:0 var(--gap-xl)}
.cols>*,main p{min-width:0;overflow-wrap:anywhere}
.tl{margin:0;padding-left:var(--gap-lg);border-left:2px solid var(--line);list-style:none}
@media (min-width:900px){.cols{grid-template-columns:3fr 2fr}}
.crit{color:var(--error)}
.warn{color:var(--warn)}
.sum{margin-top:var(--gap-xl);padding-top:var(--gap-lg);border-top:1px solid var(--line);color:var(--text-2)}
time{font:400 var(--text-size) var(--font-mono);font-variant-numeric:tabular-nums}
main{padding:var(--gap-lg)}
hr{margin:var(--gap-lg) 0;border:0;border-top:1px solid var(--line)}
button{padding:var(--gap-sm) var(--gap-lg);border:1px solid var(--outline);border-radius:var(--radius-sm);background:var(--surface);color:var(--text);font:500 14px/20px Commissioner,system-ui,sans-serif;cursor:pointer}
button:hover{background:var(--surface-high)}
button[type=submit]{border-color:var(--primary);background:var(--primary);color:var(--on-primary)}
button:disabled{opacity:.4;cursor:not-allowed}
textarea,input{box-sizing:border-box;width:100%;padding:var(--gap-sm);border:1px solid var(--line);border-radius:var(--radius-sm);background:var(--surface-lowest);color:var(--text);font:inherit}
textarea::placeholder,input::placeholder{color:var(--outline)}
textarea:focus,input:focus{border-color:var(--primary);outline:0}
h1.back{display:block}
h1.back~.brand{display:none}
h1 a{display:inline-flex;align-items:center;gap:var(--gap-xs);font:500 14px/20px Commissioner,system-ui,sans-serif}
.menu a,.tabs a{display:flex;align-items:center;box-sizing:border-box;font:500 14px/20px Commissioner,system-ui,sans-serif;letter-spacing:.1px}
.count{margin-left:auto;font:400 14px/20px var(--font-mono);font-variant-numeric:tabular-nums;color:var(--text-2)}
.count[hidden]{display:none}
.menu a{gap:var(--gap-sm);height:40px;padding:0 var(--gap-sm)}
.menu{display:none;position:fixed;inset:0 auto 0 0;width:var(--menu-width);box-sizing:border-box;padding:var(--gap-xl) var(--gap-lg);border-right:1px solid var(--line)}
.menu strong{display:block;margin-bottom:var(--gap-xl)}
.tabs{position:fixed;inset:auto 0 0;background:var(--bg);border-top:1px solid var(--line)}
.tabs ul{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
.tabs a{flex-direction:column;justify-content:center;gap:var(--gap-xs);min-height:var(--tabs-height);padding:var(--gap-sm) var(--gap-xs)}
.tabs a[aria-current=page]{color:var(--primary);background:none}
body{padding-bottom:var(--tabs-height)}
@media (min-width:900px){.menu{display:block}.tabs,.brand{display:none}h1{display:block}header{margin:0 var(--gap-xl);padding:var(--gap-lg) 0 var(--gap-md)}main{padding:var(--gap-xl)}.lbl{position:static;width:auto;height:auto;clip-path:none}body{padding:0 0 0 var(--menu-width)}}`;

/** Marks the current section, then the one refresh loop of every page: alerts and tasks every 30 s while the tab is visible. Colours the state dot, shows the time of the last answer (its `Date` header) or that the connection is lost (the last data stay), and sends each result to the page as a `data` event. */
export const PAGE_JS = `const title=document.getElementById("title");
for(const a of document.querySelectorAll("nav a"))if(a.pathname===location.pathname){a.setAttribute("aria-current","page");if(a.closest(".menu"))title.textContent=a.querySelector("span").textContent}
const u=document.getElementById("updated"),lbl=u.querySelector(".lbl"),tm=u.querySelector("time");
const words={critical:"Alerte critique en cours",warning:"Avertissements en cours",ok:"Aucune alerte en cours",unknown:"État inconnu : les alertes ne répondent pas"};
const setState=(s)=>{for(const d of document.querySelectorAll(".sdot")){d.setAttribute("data-s",s);d.setAttribute("aria-label",words[s]);d.setAttribute("title",words[s])}};
const hm=(d)=>d.toLocaleTimeString("fr-FR",{hour:"2-digit",minute:"2-digit"});
const get=(url)=>fetch(url).then(async(r)=>{if(!r.ok)throw new Error("no answer");const d=new Date(r.headers.get("date"));if(isNaN(d))throw new Error("no date");return{data:await r.json(),at:d}});
const last=[null,null];
const tick=()=>Promise.allSettled(["/api/alerts","/api/tasks"].map(get)).then((rs)=>{
rs.forEach((r,i)=>{last[i]=r.status==="fulfilled"?r.value:last[i]&&{...last[i],stale:true}});
const al=last[0];setState(!al||al.stale?"unknown":al.data.alerts.some((a)=>a.severity==="critical")?"critical":al.data.alerts.length?"warning":"ok");
const seen=last.filter(Boolean),fresh=seen.every((x)=>!x.stale);
const at=new Date(Math.min(...seen.map((x)=>x.at)));
const text=fresh&&seen.length?"Mis à jour à ":seen.length?"Connexion perdue, données de ":"Mise à jour impossible";
lbl.textContent=text;lbl.className=fresh&&seen.length?"lbl":"";tm.textContent=seen.length?hm(at):"";u.hidden=false;
const t=last[1],ok=t&&!t.stale&&t.data.configured&&!t.data.stale;
for(const n of document.querySelectorAll(".count")){n.hidden=!ok;if(ok)n.textContent="("+["decide","withClaude","authorize"].reduce((s,k)=>s+t.data.groups[k].length,0)+")"}
document.dispatchEvent(new CustomEvent("data",{detail:[...last]}))});
const poll=()=>{if(!document.hidden)tick()};
setInterval(poll,30000);document.addEventListener("visibilitychange",poll);tick();`;

/** Accueil only: problems (alerts), what is left (tasks), one summary line; each source that fails says so. */
export const HOME_JS = `if(location.pathname==="/"){
const esc=(s)=>String(s).replace(/[&<>"']/g,(c)=>"&#"+c.charCodeAt(0)+";");
const GROUPS=[["decide","décision à trancher","décisions à trancher"],["withClaude","tâche à faire avec Claude","tâches à faire avec Claude"],["authorize","PR à autoriser","PR à autoriser"]];
document.addEventListener("data",({detail:[a,t]})=>{
const alerts=a?a.data.alerts:null;
const tasks=t&&t.data.configured?t.data:null;
const old=(x,n)=>x&&x.stale?'<p role="alert">'+n+" de "+hm(x.at)+" : source injoignable.</p>":"";
const lines=tasks?GROUPS.filter(([k])=>tasks.groups[k].length).map(([k,one,many])=>{const l=tasks.groups[k];return'<li><a href="/taches"><strong>'+l.length+" "+(l.length>1?many:one)+"</strong><span>#"+l[0].number+" "+esc(l[0].title)+"</span></a></li>"}):[];
const left=tasks?GROUPS.reduce((n,[k])=>n+tasks.groups[k].length,0):0;
const problems=!alerts?'<p role="alert">Alertmanager injoignable : impossible de dire s\\'il y a des problèmes.</p>':alerts.length?"<ul>"+alerts.map((x)=>{const c=x.severity==="critical";return'<li><a href="/probleme?alerte='+encodeURIComponent(x.name)+'&debut='+encodeURIComponent(x.startsAt)+'&service='+encodeURIComponent(x.service||"")+'&etiquettes='+encodeURIComponent(JSON.stringify(x.labels||{}))+'"><span class="tag '+(c?"crit":"warn")+'">'+(c?"Critique":"Avertissement")+"</span><span>"+esc(x.summary||x.name)+"</span><code>"+esc(x.name)+"</code><time>"+hm(new Date(x.startsAt))+"</time></a></li>"}).join("")+"</ul>":"<p>Aucun problème. Dernière vérification à <time>"+hm(a.at)+"</time>.</p>";
const todo=!t?'<p role="alert">GitHub injoignable : les tâches ne peuvent pas être lues.</p>':!tasks?'<p role="alert">Tâches non configurées : pas de jeton GitHub.</p>':(left?"<ul>"+lines.join("")+"</ul>":"<p>Rien à faire.</p>")+(tasks.stale?'<p role="alert">Liste de '+hm(new Date(tasks.fetchedAt))+" : GitHub injoignable.</p>":"");
const sum=[alerts?alerts.length+(alerts.length>1?" problèmes":" problème"):"problèmes inconnus",tasks?left+" à faire":"tâches inconnues"].join(" · ");
document.getElementById("main").innerHTML="<h2>Problèmes</h2>"+problems+old(a,"Alertes")+"<h2>À faire</h2>"+todo+old(t,"Tâches")+'<p class="sum">'+sum+"</p>"})}`;

/** `/probleme?alerte=<name>&debut=<start>&service=<job>&etiquettes=<json>`: back link, big title, what is touched, "Ce qui se passe" with its timeline, advised solution beside it (below on a phone) with a link to the procedure on GitHub, raw logs folded. Firing or ended (history, 7 days); no button, no action exists yet. */
export const PROBLEM_JS = `if(location.pathname==="/probleme"){
const title=document.getElementById("title");title.className="back";title.innerHTML='<a href="/">${drawIcon(BACK)}Retour à l\\'accueil</a>';
const esc=(s)=>String(s).replace(/[&<>"']/g,(c)=>"&#"+c.charCodeAt(0)+";");
const q=new URLSearchParams(location.search),at=Date.parse(q.get("debut")),main=document.getElementById("main");
const near=(x)=>x.name===q.get("alerte")&&(x.service||"")===(q.get("service")||"")&&JSON.stringify(x.labels||{})===(q.get("etiquettes")||"{}")&&Math.abs(Date.parse(x.startsAt)-at)<=120000;
const dt=(s)=>new Date(s).toLocaleString("fr-FR",{dateStyle:"short",timeStyle:"short"});
const J=(u)=>fetch(u).then((r)=>{if(!r.ok)throw new Error(u);return r.json()});
const fail=(m)=>{main.innerHTML='<p role="alert">'+m+"</p>"};
const GH="https://github.com/docteur-turboss/trading-model/blob/main/";
(async()=>{
let x,ended=false;
try{x=(await J("/api/alerts")).alerts.find(near)}catch{return fail("Alertmanager injoignable : impossible de lire ce problème.")}
if(!x){ended=true;try{x=(await J("/api/alerts/history")).alerts.find(near)}catch{return fail("Prometheus injoignable : impossible de lire l'historique.")}}
if(!x)return fail("Problème introuvable : il date de plus de 7 jours ou n'a jamais existé.");
const t=x.text,c=x.severity==="critical";
const touched=[x.service&&"service="+x.service,...Object.entries(x.labels||{}).map(([k,v])=>k+"="+v)].filter(Boolean).map((v)=>"<code>"+esc(v)+"</code>").join(" ");
const solution=t?esc(t.solution).replace(/\\((docs\\/[\\w/.-]+\\.md(?:#[\\w-]+)?)\\)/,'(<a href="'+GH+'$1" rel="noopener noreferrer">$1</a>)'):"";
main.innerHTML='<h2 class="big">'+esc(t?t.titre:x.name)+'</h2><p><span class="tag '+(c?"crit":"warn")+'">'+(c?"Critique":"Avertissement")+"</span> <code>"+esc(x.name)+"</code> "+touched+"</p>"+(ended?'<p class="old"><strong>Terminé</strong> : ce problème est résolu, il reste consultable pendant 7 jours.</p>':"")+'<div class="cols"><section><h2>Ce qui se passe</h2><p>'+esc(t?t.explication:x.summary||"Aucune explication connue pour cette alerte.")+'</p><ol class="tl"><li>Début : <time>'+dt(x.startsAt)+"</time></li><li>"+(ended?"Fin : <time>"+dt(x.endsAt)+"</time>":"Toujours en cours")+"</li></ol></section>"+(t?"<section><h2>Solution conseillée</h2><p>"+solution+"</p></section>":"")+'</div><details><summary>Logs bruts</summary><pre id="logs">Chargement…</pre></details>';
const logs=document.getElementById("logs");
try{const l=await J(ended?"/api/alerts/ended/logs?"+new URLSearchParams({name:x.name,startsAt:x.startsAt,service:x.service||"",etiquettes:JSON.stringify(x.labels||{})}):"/api/alerts/"+x.fingerprint+"/logs");logs.textContent=!l.service?"Cette alerte n'est liée à aucun service : pas de logs.":l.lines.length?l.lines.join("\\n"):"Aucune ligne de log."}catch{logs.textContent="Loki injoignable : logs non lus."}
})()}`;

/** Tâches: the four groups, "En pause" folded; each decision has its issue text, its options with advantage and cost, the recommendation, a copy-context button, buttons (they fill the text), a free text, the exact preview of the comment, and one `id` per form so a double send publishes once. The lists are redrawn only when they change, so a draft is kept. */
export const TASKS_JS = `if(location.pathname==="/taches"){
const esc=(s)=>String(s).replace(/[&<>"']/g,(c)=>"&#"+c.charCodeAt(0)+";");
const G=[["decide","À trancher"],["withClaude","Avec Claude"],["authorize","PR à autoriser"],["paused","En pause"]];
const drafts={},ids={};let shown="";
const card=(t)=>{const n=t.number,d="\\n"+esc(drafts[n]||""),o=t.options||[];ids[n]??=crypto.randomUUID();return'<details open><summary>Fiche de décision</summary><pre>'+esc(t.body||"Issue sans texte.")+"</pre>"+(o.length?"<ul>"+o.map((x)=>"<li><strong>"+x.number+". "+esc(x.label)+"</strong>"+(x.atout?"<br>"+esc(x.atout):"")+(x.consequence?"<br>"+esc(x.consequence):"")+"</li>").join("")+"</ul>"+(t.recommendation?"<p><strong>"+esc(t.recommendation)+"</strong></p>":""):"<p>Pas d'options structurées : réponse libre.</p>")+'</details><form data-n="'+n+'"><p>'+o.map((x)=>'<button type="button" data-opt="Option '+x.number+'">Option '+x.number+"</button>").join(" ")+' <button type="button" data-copy="'+n+'">Copier le contexte</button></p><textarea required aria-label="Réponse à #'+n+'">'+d+'</textarea><p>Commentaire publié, exactement :</p><pre class="preview">'+d+'</pre><button type="submit">Envoyer</button> <span class="status" role="status"></span></form>'};
const byN={};
const item=(t,k)=>{byN[t.number]=t;return'<li><a href="'+esc(t.url)+'">#'+t.number+" "+esc(t.title)+"</a>"+(t.missing?"<p>"+esc(t.missing)+"</p>":"")+(k==="decide"?card(t):"")+"</li>"};
document.addEventListener("data",({detail:[,t]})=>{
if(!t||!t.data.configured){if(!t)document.getElementById("main").innerHTML='<p role="alert">GitHub injoignable : les tâches ne peuvent pas être lues.</p>';return}
const g=t.data.groups,key=JSON.stringify(g);if(key===shown)return;shown=key;
document.getElementById("main").innerHTML=G.map(([k,h])=>{const l=g[k].length?"<ul>"+g[k].map((x)=>item(x,k)).join("")+"</ul>":"<p>Rien.</p>";return k==="paused"?"<details><summary>"+h+" ("+g[k].length+")</summary>"+l+"</details>":"<h2>"+h+"</h2>"+l}).join("")});
const set=(f,text)=>{drafts[f.dataset.n]=text;f.querySelector("textarea").value=text;f.querySelector(".preview").textContent=text};
document.addEventListener("click",(e)=>{const b=e.target.closest("[data-opt]"),c=e.target.closest("[data-copy]");if(b)set(b.closest("form"),b.dataset.opt);if(c){const t=byN[c.dataset.copy];navigator.clipboard.writeText("Issue #"+t.number+" "+t.title+"\\n"+t.url+"\\n\\n"+(t.body||"")+"\\n\\n"+(t.options||[]).map((x)=>[x.number+". "+x.label,x.atout,x.consequence].filter(Boolean).join("\\n")).join("\\n")+(t.recommendation?"\\n\\n"+t.recommendation:"")).then(()=>{c.textContent="Copié"},()=>{c.textContent="Copie impossible"})}});
document.addEventListener("input",(e)=>{const f=e.target.closest("form[data-n]");if(f)set(f,e.target.value)});
document.addEventListener("submit",(e)=>{const f=e.target.closest("form[data-n]");if(!f)return;e.preventDefault();
const n=f.dataset.n,st=f.querySelector(".status");st.textContent="Envoi…";
fetch("/api/tasks/"+n+"/answer",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:ids[n],text:f.querySelector("textarea").value})}).then(async(r)=>{const b=await r.json().catch(()=>({}));if(!r.ok)throw new Error(b.error||"refusé");set(f,"");ids[n]=crypto.randomUUID();st.textContent="Publié."}).catch((err)=>{st.textContent="Échec : "+err.message})})}`;
