/** Import rules of src (ADR-0015, ADR-0016, ADR-0029): `bun run arch:check`. Manifests and dead exports: knip (`bun run deps:check`). */
const { existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

// Build order of AGENTS.md: a package never imports a later one, so the package graph stays acyclic.
const ORDER = ["primitives", "contracts", "runtime-http", "persistence", "model-runtime", "messaging-client"];
// Service main and bin targets, dist/X.js read as src/X.ts: every src file must be reachable from one (ADR-0029).
// A `new Worker(path)` target is invisible to the import graph: list it here.
const ENTRIES = readdirSync(join(__dirname, "services"))
	.filter((name) => existsSync(join(__dirname, "services", name, "package.json")))
	.flatMap((name) => {
		const { main, bin = {} } = require(`./services/${name}/package.json`);
		return [main, ...Object.values(bin)].map((target) => `^services/${name}/${target.replace(/^\.\/dist\/(.*)\.js$/, "src/$1.ts")}$`);
	});
ENTRIES.push("^services/trader-trainer/src/adapters/outbound/training-worker/training-worker\\.ts$");
/** A service src directory named `dir` at any depth. */
const layer = (dir) => `^services/[^/]+/src/(${dir}/|.*/${dir}/)`;

module.exports = {
	forbidden: [
		{ name: "no-runtime-cycle", severity: "error", from: {}, to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } } },
		{ name: "no-unreachable", severity: "error", from: { path: ENTRIES }, to: { path: "^(packages|services)/[^/]+/src/", pathNot: ENTRIES, reachable: false } },
		{ name: "no-unresolvable", severity: "error", from: {}, to: { couldNotResolve: true } },
		{
			name: "no-deep-package-import",
			comment: "Another workspace reaches a package only through its exports (ADR-0016).",
			severity: "error",
			from: { path: "^(packages|services)/([^/]+)/" },
			to: { path: "^packages/[^/]+/src/(adapters|application|infrastructure|domain)/", pathNot: "^$1/$2/" },
		},
		{ name: "no-self-import-by-name", severity: "error", from: { path: "^packages/([^/]+)/" }, to: { path: "^packages/$1/", dependencyTypes: ["aliased"] } },
		{
			name: "application-not-to-adapters",
			severity: "error",
			from: { path: layer("application"), pathNot: "/src/application/(index|server|telemetry)\\.ts$" },
			// A bin (signal-backfill) wires its adapters by dynamic import, as a composition root.
			to: { path: "/(adapters|infrastructure)/", dependencyTypesNot: ["dynamic-import"] },
		},
		{
			name: "outbound-not-to-application",
			severity: "error",
			// Baseline: the trainer worker runs application/training-session in its thread (issue #4783 follow-up).
			from: { path: "/src/adapters/outbound/", pathNot: "/trader-trainer/src/adapters/outbound/training-worker/" },
			to: { path: "/src/application/" },
		},
		{
			name: "domain-pure",
			severity: "error",
			from: { path: layer("domain") },
			to: { path: ["/src/(adapters|infrastructure|application|config)/", "node_modules/(express|ioredis|mysql2|prom-client)/"] },
		},
		{ name: "adapters-not-to-config", severity: "error", from: { path: layer("adapters") }, to: { path: "^services/[^/]+/src/config/", pathNot: "/src/config/metrics(\\.ts|/)" } },
		...ORDER.slice(0, -1).map((pkg, i) => ({ name: `package-order-${pkg}`, severity: "error", from: { path: `^packages/${pkg}/` }, to: { path: `^packages/(${ORDER.slice(i + 1).join("|")})/` } })),
	],
	options: {
		exclude: "\\.(spec|test|d)\\.ts$",
		doNotFollow: "node_modules",
		tsPreCompilationDeps: true,
		enhancedResolveOptions: { exportsFields: [] },
		webpackConfig: { fileName: ".dependency-cruiser.cjs" },
	},
};

// Read as a webpack config (options.webpackConfig), hidden from the schema check: workspace imports resolve to the
// package src (the exports map dist/X.js to src/X.ts), so no build is needed.
Object.defineProperty(module.exports, "resolve", {
	value: { alias: Object.fromEntries(ORDER.map((pkg) => [`@trading-model/${pkg}`, join(__dirname, "packages", pkg, "src")])), extensions: [".ts", ".js", ".json"] },
});
