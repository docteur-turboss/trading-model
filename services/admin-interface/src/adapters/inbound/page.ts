/** Product name, written once: the page title, the menu and the phone header read it from here. */
const PRODUCT_NAME = "Sentinelle";

/** Sections of the shared layout, in the order of the mockups (docs/design/admin-interface); `icon` is an SVG path, `short` the phone tab label. */
export const SECTIONS = [
	{
		path: "/",
		label: "Accueil",
		tab: true,
		icon: "M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10",
	},
	{
		path: "/taches",
		label: "Tâches",
		tab: false,
		icon: "M9 6h12M9 12h12M9 18h12M3 6l1.5 1.5L7 5M3 12l1.5 1.5L7 11M3 18l1.5 1.5L7 17",
	},
	{
		path: "/portefeuille",
		label: "Portefeuille",
		tab: true,
		icon: "M3 7h16a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2zM3 7V5a2 2 0 012-2h12M16 14h2",
	},
	{
		path: "/infrastructure",
		label: "Infrastructure",
		short: "Infra",
		tab: true,
		icon: "M12 7v5M12 12l-6 6M12 12l6 6M12 3a2 2 0 100 4 2 2 0 000-4zM5 18a2 2 0 100 4 2 2 0 000-4zM19 18a2 2 0 100 4 2 2 0 000-4z",
	},
	{
		path: "/risque",
		label: "Risque",
		tab: true,
		icon: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
	},
	{
		path: "/journal",
		label: "Journal",
		tab: false,
		icon: "M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3zM5 17a3 3 0 013-3h11",
	},
];

/** Stable address of one problem, usable in a notification: its name and its start (the history keeps no fingerprint). */
export const PROBLEM_PATH = "/probleme";

const FLASK =
	"M9 3h6M10 3v6L4.5 19a1.5 1.5 0 001.3 2h12.4a1.5 1.5 0 001.3-2L14 9V3M7.5 15h9";
const drawIcon = (path: string) =>
	`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;

/** State dot before the product name: `app.js` sets its colour and its words from the alerts. */
const STATE_DOT =
	'<span class="sdot" role="img" data-s="unknown" aria-label="État inconnu" title="État inconnu"></span>';

const link = (section: (typeof SECTIONS)[number], tab = false) =>
	`<li><a href="${section.path}">${drawIcon(section.icon)}<span>${tab ? (section.short ?? section.label) : section.label}</span></a></li>`;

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
:root{--font-display:"Red Hat Display",system-ui,sans-serif;--font-mono:"Red Hat Mono",ui-monospace,monospace;--bg:#0d141c;--surface:#192028;--surface-high:#242b33;--text:#dce3ee;--text-2:#c3c6d1;--line:#43474f;--primary:#a7c8ff;--ok:#4ae176;--warn:#ffb95f;--error:#ffb3ad;--gap-xs:4px;--gap-sm:8px;--gap-md:12px;--gap-lg:16px;--gap-xl:24px;--radius:6px;--radius-sm:4px;--text-size:14px;--menu-width:224px;--tabs-height:56px}
@media (max-width:899px){:root{--text-size:15px}}
body{margin:0;background:var(--bg);color:var(--text);font:400 var(--text-size)/1.5 Commissioner,system-ui,sans-serif}
a{color:var(--text-2);text-decoration:none;border-radius:var(--radius-sm)}
a:hover{color:var(--text)}
a:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
pre{overflow:auto;font:400 var(--text-size) var(--font-mono)}
.old{color:var(--text-2)}
a[aria-current=page]{color:var(--text);background:var(--surface-high)}
svg{flex:none;width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
ul{list-style:none;margin:0;padding:0}
header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--gap-sm) var(--gap-md);padding:var(--gap-md) var(--gap-lg);border-bottom:1px solid var(--line)}
h1,.brand,.menu strong{margin:0;font:600 16px/22px var(--font-display)}
h1{display:none}
.lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
#updated[hidden]{display:none}
.status,.badge,#updated{display:flex;align-items:center;gap:var(--gap-sm)}
.status{flex-wrap:wrap;gap:var(--gap-md)}
.badge{border:1px solid var(--line);border-radius:var(--radius-sm);padding:var(--gap-xs) var(--gap-sm);font-weight:500}
.badge svg{width:16px;height:16px}
.sdot{display:inline-block;width:10px;height:10px;margin-right:var(--gap-sm);border-radius:50%;background:#8d919a}
.sdot[data-s=critical]{background:var(--error)}
.sdot[data-s=warning]{background:var(--warn)}
.sdot[data-s=ok]{background:var(--ok)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--warn)}
main h2{margin:var(--gap-xl) 0 var(--gap-sm);font:600 16px/22px var(--font-display);color:var(--text-2)}
main li a{display:flex;flex-wrap:wrap;align-items:center;gap:var(--gap-xs) var(--gap-md);padding:var(--gap-sm) 0;border-bottom:1px solid var(--line)}
.tag{padding:var(--gap-xs) var(--gap-sm);border:1px solid;border-radius:var(--radius-sm);font-weight:500}
.big{margin:var(--gap-lg) 0 var(--gap-sm);font:600 28px/36px var(--font-display);color:var(--text);overflow-wrap:anywhere}
.cols{display:grid;gap:0 var(--gap-xl)}
.cols>*,main p{min-width:0;overflow-wrap:anywhere}
.steps{display:flex;flex-direction:column;gap:var(--gap-md);margin:0;padding:0;list-style:none;counter-reset:step}.steps li{display:flex;align-items:baseline;gap:var(--gap-sm);counter-increment:step;font:400 15px/22px Commissioner,system-ui,sans-serif;color:var(--text)}.steps li::before{content:counter(step)".";flex:none;font:500 14px/20px var(--font-mono);font-variant-numeric:tabular-nums;color:var(--text-2)}.proc{display:inline-flex;align-items:center;gap:var(--gap-xs);margin-top:var(--gap-lg);color:var(--primary);font:400 15px/22px Commissioner,system-ui,sans-serif}
.tl{margin:0;padding-left:var(--gap-lg);border-left:2px solid var(--line);list-style:none}
@media (min-width:900px){.cols{grid-template-columns:3fr 2fr}}
.crit{color:var(--error)}
.warn{color:var(--warn)}
.sum{margin-top:var(--gap-xl);padding-top:var(--gap-lg);border-top:1px solid var(--line);color:var(--text-2)}
time{font:400 var(--text-size) var(--font-mono);font-variant-numeric:tabular-nums}
main{padding:var(--gap-lg)}
.menu a,.tabs a{display:flex;align-items:center;box-sizing:border-box;font-weight:500}
.menu a{gap:var(--gap-sm);height:40px;padding:0 var(--gap-sm)}
.menu{display:none;position:fixed;inset:0 auto 0 0;width:var(--menu-width);box-sizing:border-box;padding:var(--gap-xl) var(--gap-lg);border-right:1px solid var(--line)}
.menu strong{display:block;margin-bottom:var(--gap-xl)}
.tabs{position:fixed;inset:auto 0 0;background:var(--bg);border-top:1px solid var(--line)}
.tabs ul{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
.tabs a{flex-direction:column;justify-content:center;gap:var(--gap-xs);min-height:var(--tabs-height);padding:var(--gap-sm) var(--gap-xs)}
.tabs a[aria-current=page]{color:var(--primary);background:none}
body{padding-bottom:var(--tabs-height)}
@media (min-width:900px){.menu{display:block}.tabs,.brand{display:none}h1{display:block}header{margin:0 var(--gap-xl);padding:var(--gap-lg) 0 var(--gap-md)}.lbl{position:static;width:auto;height:auto;clip-path:none}body{padding:0 0 0 var(--menu-width)}}`;

/** Marks the current section, then the one refresh loop of every page: alerts and tasks every 30 s while the tab is visible. Colours the state dot, shows the time of the last answer (its `Date` header) or that the connection is lost (the last data stay), and sends each result to the page as a `data` event. */
export const PAGE_JS = `const title=document.getElementById("title");
for(const a of document.querySelectorAll("nav a"))if(a.pathname===location.pathname){a.setAttribute("aria-current","page");if(a.closest(".menu"))title.textContent=a.textContent}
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
document.getElementById("title").textContent="Problème";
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
const link=(f)=>'<a href="'+GH+f+'" rel="noopener noreferrer">'+f+"</a>";
const solution=!t?"":Array.isArray(t.solution)?'<ol class="steps">'+t.solution.map((e)=>"<li>"+esc(e)+"</li>").join("")+"</ol>"+(t.procedure?'<a class="proc" href="'+GH+esc(t.procedure)+'" rel="noopener noreferrer">Voir la procédure<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h5"/></svg></a>':""):"<p>"+esc(t.solution).replace(/\\((docs\\/[\\w/.-]+\\.md(?:#[\\w-]+)?)\\)/,(_,f)=>"("+link(f)+")")+"</p>";
main.innerHTML='<p><a href="/">← Accueil</a></p><h2 class="big">'+esc(t?t.titre:x.name)+'</h2><p><span class="tag '+(c?"crit":"warn")+'">'+(c?"Critique":"Avertissement")+"</span> <code>"+esc(x.name)+"</code> "+touched+"</p>"+(ended?'<p class="old"><strong>Terminé</strong> : ce problème est résolu, il reste consultable pendant 7 jours.</p>':"")+'<div class="cols"><section><h2>Ce qui se passe</h2><p>'+esc(t?t.explication:x.summary||"Aucune explication connue pour cette alerte.")+'</p><ol class="tl"><li>Début : <time>'+dt(x.startsAt)+"</time></li><li>"+(ended?"Fin : <time>"+dt(x.endsAt)+"</time>":"Toujours en cours")+"</li></ol></section>"+(t?"<section><h2>Solution conseillée</h2>"+solution+"</section>":"")+'</div><details><summary>Logs bruts</summary><pre id="logs">Chargement…</pre></details>';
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
const item=(t,k)=>{byN[t.number]=t;return'<li><a href="'+esc(t.url)+'">#'+t.number+" "+esc(t.title)+"</a>"+(k==="decide"?card(t):"")+"</li>"};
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
