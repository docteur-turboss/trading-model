/**
 * Finds configuration no deployment can turn on (ADR-0029: a client behind `WS_URL`, set nowhere, never started).
 * Each variable src reads (Zod env schema keys, `process.env.X`) is looked up in the deployment profiles:
 *   - required: no default; set nowhere = a service that cannot start
 *   - default:  has a default, so its code path runs either way
 *   - optional, or off (a switch defaulting to false): set nowhere = code that never runs, unless ALLOWED_UNSET
 * Also fails on `env.X` / `ENV.X` no schema declares (Zod drops unknown keys: always undefined)
 * on a variable with no row in docs/deployment/ENV.md and on a compose `${X:?}` without `X=` in .env.example.
 *
 * Usage: node scripts/config-flags-check.mjs [--list]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exitOnErrors, ROOT, rel, walk, workspaceDirs } from "./lib/fs.mjs";

const LIST = process.argv.includes("--list");

/** A `featureFlag(false)` behaviour shipped off (ADR-0039): the named decision wants it compared with the default before anyone turns it on. */
const optIn = (decision) => `opt-in behaviour of ${decision}: the owner turns it on per deployment, off keeps the previous training`;

/**
 * Optional variables that no profile sets on purpose. Each entry says why the
 * code behind it is still meant to exist; "nobody needs it yet" is not a reason.
 */
const ALLOWED_UNSET = {
	FEATURE_SIGNAL_INPUTS: optIn("ADR-0081"),
	FEATURE_INPUT_MASK_GENE: optIn("ADR-0082"),
	TRAINER_INPUT_MASK_PROTECT_CANDLE: optIn("ADR-0082"),
	FEATURE_SHARED_TRUNK: optIn("ADR-0076 step 1"),
	FEATURE_MARKET_INPUT_GROUPS: optIn("ADR-0099"),
	FEATURE_TOPOLOGY_GENES: optIn("ADR-0076 step 3"),
	FEATURE_SHARED_ENCODERS: optIn("ADR-0076 step 2"),
	FEATURE_SECTOR_MANAGER: optIn("ADR-0076 step 4"),
	FEATURE_ANALYST_SIGNAL_VECTOR: optIn("#4185"),
	FEATURE_ALLOCATOR: optIn("ADR-0076 step 5"),
	FEATURE_ALLOCATOR_LEVERAGE: optIn("ADR-0076 §8"),
	FEATURE_ALLOCATOR_EVENTS: optIn("ADR-0076 §5"),
	FEATURE_ACTION_SPACE_GENE: optIn("ADR-0076"),
	FEATURE_EVENT_DRIVEN_DECISIONS: optIn("ADR-0076 §5"),
	FEATURE_ANCHORED_EVENT_DECISIONS: optIn("ADR-0076 §5"),
	FEATURE_EXTRA_EVENT_DETECTORS: optIn("ADR-0076 §5"),
	BROKER_API_KEY: "live keys exist in the production Secret only and no live adapter ships yet (ADR-0064 §6): the code refuses to start paper mode when they are present",
	BROKER_API_SECRET: "same as BROKER_API_KEY",
	AUDIT_ANCHOR_REQUIRED: "set true by the production target, removed until ADR-0098 is decided: there audit-logger must refuse to start without an anchor bucket",
};

/** Profiles: what a real deployment can set. Tests and docs are not profiles. */
const PROFILE_ROOTS = [".env.example", "docker-compose.yml", "deploy", ".github/workflows/deploy.yml"];
const PROFILE_FILE = /(\.ya?ml|\.tpl|\.conf|\.hcl|\.sh|\.env\.example|Dockerfile|\.json)$/;

const ENV_KEY = /^\s*([A-Z][A-Z0-9_]{2,}):\s*(z\b|featureFlag\b|[A-Za-z]+Schema\b)/;
const PARSED_ENV_READ = /\b(?:env|ENV)\.([A-Z][A-Z0-9_]{2,})\b/g;
const PROCESS_ENV = /process\.env(?:\.([A-Z][A-Z0-9_]+)|\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\])/g;

const sourceFiles = workspaceDirs().flatMap((dir) => walk(join(dir, "src"), (file) => /\.tsx?$/.test(file) && !/\.(spec|d)\.ts$/.test(file)));

/** name -> { kinds, sources }: variables a schema or `process.env` reads. */
const read = new Map();
/** name -> files reading it from a parsed env object (`env.X`, `ENV.X`). */
const parsedReads = new Map();
function record(name, kind, file) {
	const entry = read.get(name) ?? { kinds: new Set(), sources: new Set() };
	entry.kinds.add(kind);
	entry.sources.add(rel(file));
	read.set(name, entry);
}

for (const file of sourceFiles) {
	const lines = readFileSync(file, "utf8").split("\n");
	for (let i = 0; i < lines.length; i++) {
		const key = ENV_KEY.exec(lines[i]);
		if (key) {
			// The schema of a key runs until the next key or the end of the object.
			let schema = lines[i];
			for (let j = i + 1; j < lines.length && !ENV_KEY.test(lines[j]) && !/^\s*}/.test(lines[j]); j++) {
				schema += lines[j];
			}
			const kind = /(\.default|featureFlag)\(\s*["']?false["']?\s*\)/.test(schema)
				? "off"
				: /\.default\(|\.catch\(|featureFlag\(/.test(schema)
					? "default"
					: /\.optional\(\)/.test(schema)
						? "optional"
						: "required";
			record(key[1], kind, file);
		}
		for (const [, name] of lines[i].matchAll(PARSED_ENV_READ)) {
			const files = parsedReads.get(name) ?? new Set();
			files.add(rel(file));
			parsedReads.set(name, files);
		}
		for (const match of lines[i].matchAll(PROCESS_ENV)) {
			const rest = lines[i].slice(match.index + match[0].length);
			record(match[1] || match[2], /^\s*(\?\?|\|\|)/.test(rest) ? "default" : "optional", file);
		}
	}
}

const profileFiles = PROFILE_ROOTS.flatMap((path) => walk(join(ROOT, path), (file) => PROFILE_FILE.test(file) || file.endsWith(".env.example")));
const profileText = profileFiles.map((file) => readFileSync(file, "utf8")).join("\n");
const definedIn = (name) => new RegExp(`(^|[^A-Z0-9_])${name}([^A-Z0-9_]|$)`, "m").test(profileText);
/**
 * A switch counts as set only when a profile turns it on: `X: "true"`,
 * `X=1`, `X: ${X:-true}`, a K8s `- name: X` / `value: "true"` pair, or a
 * kustomize patch `path: /data/X` / `value: "true"`.
 */
const switchedOnIn = (name) =>
	new RegExp(`(^|[^A-Z0-9_])${name}["']?\\s*[:=]\\s*(\\$\\{${name}:-)?["']?(true|1)\\b`, "m").test(profileText) ||
	new RegExp(`(name:\\s*["']?|path:\\s*/data/)${name}["']?\\s*\\n\\s*value:\\s*["']?(true|1)\\b`, "m").test(profileText);

/** The weakest guarantee wins: a variable optional anywhere can be left unset. */
const kindOf = (entry) => ["off", "optional", "required"].find((kind) => entry.kinds.has(kind)) ?? "default";

/** A switch is set only when turned on; any other variable when a profile names it. */
const isSet = (name, kind) => (kind === "off" ? switchedOnIn(name) : definedIn(name));

/** First cell of every table row: where ENV.md documents a variable. */
const documented = readFileSync(join(ROOT, "docs/deployment/ENV.md"), "utf8")
	.match(/^\|[^|\n]*/gm)
	.join("\n");

const errors = [];
const rows = [];
for (const [name, entry] of [...read].sort(([a], [b]) => a.localeCompare(b))) {
	const kind = kindOf(entry);
	const defined = isSet(name, kind);
	rows.push({ variable: name, kind, defined });
	if (!documented.includes(`\`${name}\``)) errors.push(`${name}: no row in docs/deployment/ENV.md (${[...entry.sources].join(", ")})`);
	if (defined) continue;
	if ((kind === "optional" || kind === "off") && !ALLOWED_UNSET[name]) {
		errors.push(`${name}: ${kind}, set by no deployment profile — the code it turns on never runs (${[...entry.sources].join(", ")})`);
	}
	if (kind === "required") {
		errors.push(`${name}: required, set by no deployment profile — the service cannot start (${[...entry.sources].join(", ")})`);
	}
}
for (const [name, files] of [...parsedReads].sort(([a], [b]) => a.localeCompare(b))) {
	if (!read.has(name)) {
		errors.push(`${name}: read from a parsed env but declared by no schema — always undefined (${[...files].join(", ")})`);
	}
}
// Every `${X:?}` needs an uncommented `X=` line in .env.example (it may be empty: secrets are left blank so a raw copy is refused by compose).
const envExample = readFileSync(join(ROOT, ".env.example"), "utf8");
for (const [, name] of readFileSync(join(ROOT, "docker-compose.yml"), "utf8").matchAll(/\$\{([A-Z0-9_]+):\?/g)) {
	if (!new RegExp(`^${name}=`, "m").test(envExample)) errors.push(`${name}: required by docker-compose.yml but has no uncommented line in .env.example`);
}
for (const name of Object.keys(ALLOWED_UNSET)) {
	if (!read.has(name)) errors.push(`${name}: in ALLOWED_UNSET but no code reads it`);
	else if (isSet(name, kindOf(read.get(name)))) errors.push(`${name}: in ALLOWED_UNSET but a profile sets it; drop the exception`);
}

if (LIST) console.table(rows);
if (errors.length) {
	console.error("Set the variable in a profile, remove the code it gates, or add it to ALLOWED_UNSET with a reason; document every variable in docs/deployment/ENV.md.");
}
exitOnErrors("config-flags check failed", errors);
console.log(`config-flags OK: ${rows.length} variables read, ${profileFiles.length} profile files`);
