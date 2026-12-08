import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { Signal } from "@trading-model/contracts/wire/signals";
import {
	loadSignalRegistry,
	parseSignalRegistry,
	SIGNAL_REGISTRY,
} from "../../../src/config/signal-registry";
import REGISTRY_FILE from "../../../src/config/signal-registry.json";

/** A copy of the shipped registry to break one thing at a time. */
function registry(): any {
	return structuredClone(REGISTRY_FILE);
}

const KEY_AUTH = {
	type: "api_key",
	env: "SIGNAL_KEY_FRED",
	in: "query",
	name: "api_key",
};

const RESTRICTED = {
	terms: "non-commercial",
	restrictions: "personal use only (read 2026-11-15)",
};

function sourceOf(file: any, id: string): any {
	return file.sources.find((source: { id: string }) => source.id === id);
}

function assetOf(file: any, id: string): any {
	return file.assets.find((asset: { id: string }) => asset.id === id);
}

const ECB = "ecb-aaa-yield-10y";
const NWS = "nws-kansas-wheat-belt";
const WIKI = "wikipedia-pageviews";

type Break = (file: any) => unknown;
const inSource =
	(id: string, patch: object): Break =>
	(file) =>
		Object.assign(sourceOf(file, id), patch);
const inPolicy =
	(id: string, patch: object): Break =>
	(file) =>
		Object.assign(sourceOf(file, id).accessPolicy, patch);
const inRequest =
	(id: string, patch: object): Break =>
	(file) =>
		Object.assign(sourceOf(file, id).requests[0], patch);
const inAsset =
	(id: string, patch: object): Break =>
	(file) =>
		Object.assign(assetOf(file, id), patch);

describe("signal registry — the shipped file", () => {
	it("loads with test sources of the six dimensions", () => {
		const dimensions = SIGNAL_REGISTRY.sources.flatMap((source) =>
			source.requests.map((request) => request.dimension)
		);

		expect([...new Set(dimensions)].sort()).toEqual([
			"contextual",
			"fundamental",
			"legal",
			"macro",
			"market",
			"social",
		]);
	});

	it("gives the weather to the whole agriculture sector, not to one asset", () => {
		const weather = SIGNAL_REGISTRY.sources.find(
			(source) => source.id === "nws-kansas-wheat-belt"
		);

		expect(weather?.requests.map((request) => request.subject)).toEqual([
			{ sector: "agriculture" },
		]);
	});

	it("gives the EIA series to the whole energy sector, its key only in the query", () => {
		const eia = SIGNAL_REGISTRY.sources.find(
			(source) => source.id === "eia-weekly-energy"
		);

		expect(eia?.requests.map((request) => request.subject)).toEqual(
			new Array(4).fill({ sector: "energy" })
		);
		expect(eia?.accessPolicy.auth).toMatchObject({
			env: "SIGNAL_KEY_EIA",
			in: "query",
		});
		expect(eia?.accessPolicy.maxRequestsPerDay).toBeDefined();
		expect(SIGNAL_REGISTRY.assets.get("XLE")?.sector).toBe("energy");
	});

	it("freezes no calendar year in a request URL: {year} or a relative window", () => {
		const urls = SIGNAL_REGISTRY.sources.flatMap((s) =>
			s.requests.map((r) => r.url)
		);

		expect(urls.filter((url) => /(?<!\d)20\d\d(?!\d)/.test(url))).toEqual([]);
	});

	it("only holds free sources, Twelve Data alone is non-commercial", () => {
		const policies = SIGNAL_REGISTRY.sources.map((s) => s.accessPolicy);

		expect(
			SIGNAL_REGISTRY.sources
				.filter((s) => s.accessPolicy.terms === "non-commercial")
				.map((s) => s.id)
		).toEqual(["twelvedata-daily-prices"]);
		// A free key is allowed: a source without it is disabled alone.
		expect(
			policies.every(
				(p) => p.auth === "none" || p.auth.env.startsWith("SIGNAL_KEY_")
			)
		).toBe(true);
	});

	it("requests Federal Register counts up to yesterday, one metric per document type", () => {
		const metrics = [
			["NOTICE", "documents_notices"],
			["PRORULE", "documents_proposed_rules"],
			["RULE", "documents_final_rules"],
		];
		const requests = sourceOf(
			registry(),
			"federal-register-documents"
		).requests;
		for (const sector of ["crypto", "technology"]) {
			const mine = requests.filter((r: any) => r.subject.sector === sector);
			const pairs = mine.map((r: any) => [
				/\[type\]\[\]=(\w+)/.exec(r.url)?.[1],
				r.params.metric,
			]);
			expect(pairs.sort()).toEqual(metrics);
		}
		for (const r of requests) {
			expect(r.url).toContain("[publication_date][lte]={date-1}&");
		}
	});
});

describe("parseSignalRegistry", () => {
	it.each([
		["a crypto", "BTC", { assetClass: "crypto", replication: "physical" }],
		["an equity", "AAPL", { assetClass: "equity", replication: "physical" }],
		["a bond", "EA_AAA_10Y", { assetClass: "bond", replication: "physical" }],
		[
			"an etf, class out of the list",
			"GLD",
			{ assetClass: "gold", replication: "physical" },
		],
		[
			"an etf, replication out of the list",
			"GLD",
			{ assetClass: "commodity", replication: "swap" },
		],
	])("refuses exposure on %s", (_name, id, exposure) => {
		const file = registry();
		assetOf(file, id).exposure = exposure;

		expect(() => parseSignalRegistry(file)).toThrow();
	});

	it("refuses exposure on a real estate asset", () => {
		const file = registry();
		Object.assign(assetOf(file, "BTC"), {
			assetType: "real_estate",
			identifier: { scheme: "insee", code: "75056" },
			exposure: { assetClass: "real_estate", replication: "physical" },
		});

		expect(() => parseSignalRegistry(file)).toThrow();
	});

	it.each([
		[
			"an asset declared twice",
			(file: any) => file.assets.push({ ...file.assets[0] }),
			"asset BTC declared twice",
		],
		[
			"a source declared twice",
			(file: any) => file.sources.push({ ...file.sources[0] }),
			"source ecb-aaa-yield-10y declared twice",
		],
		[
			"a request on an unknown asset",
			inRequest(ECB, { subject: { assetId: "DOGE" } }),
			"source ecb-aaa-yield-10y, request 0: unknown asset DOGE",
		],
		[
			"a request on a sector without asset",
			inRequest(NWS, { subject: { sector: "utilities" } }),
			"source nws-kansas-wheat-belt, request 0: no asset in sector utilities",
		],
		[
			"a request on an area no asset has",
			inRequest(NWS, { subject: { area: "JP" } }),
			"source nws-kansas-wheat-belt, request 0: no asset in area JP",
		],
		[
			"an unknown adapter",
			inSource(WIKI, { adapter: "reddit" }),
			"source wikipedia-pageviews: unknown adapter reddit",
		],
		// Refused by the schema: the Protocol enum only lists protocols with a worker.
		[
			"a protocol without worker",
			inSource(WIKI, { protocol: "html_scrape" }),
			'"protocol"',
		],
		[
			"an invalid schedule",
			inSource(WIKI, { schedule: "every hour" }),
			'source wikipedia-pageviews: invalid schedule "every hour"',
		],
		[
			"a dimension the source does not cover",
			(file: any) => {
				sourceOf(file, "sec-edgar-eps-diluted").templates[0].dimension =
					"legal";
			},
			"source sec-edgar-eps-diluted, request 0: legal is not covered by the source or not applicable to its subject",
		],
		[
			"a dimension that does not apply to the asset",
			(file: any) => {
				const pageviews = sourceOf(file, "wikipedia-pageviews");
				pageviews.covers.push({ assetType: "bond", dimension: "social" });
				pageviews.templates[0].select = { assetIds: ["EA_AAA_10Y"] };
			},
			"source wikipedia-pageviews, template 0: social not applicable to asset EA_AAA_10Y",
		],
		[
			"a dimension whose payload the adapter does not write",
			(file: any) => {
				const weather = sourceOf(file, "nws-kansas-wheat-belt");
				weather.covers.push({
					assetType: "commodity_proxy",
					dimension: "macro",
				});
				weather.requests[0].dimension = "macro";
			},
			"source nws-kansas-wheat-belt, request 0: adapter nws-latest-observation writes no macro payload",
		],
		[
			"params the adapter cannot use",
			inRequest(NWS, { params: { variables: "elevation" } }),
			"source nws-kansas-wheat-belt, request 0: params",
		],
		[
			"a URL placeholder other than {date-N} or {year}",
			inRequest(ECB, { url: "https://data-api.ecb.europa.eu/{today}" }),
			"source ecb-aaa-yield-10y, request 0: URL placeholder other than {date-N} or {year}",
		],
		[
			"a maxAgeSeconds shorter than the period of the cron",
			inSource(NWS, { maxAgeSeconds: 600 }),
			"maxAgeSeconds is shorter than the period of schedule",
		],
	])("refuses %s", (_label, breakIt, message) => {
		const file = registry();
		breakIt(file);

		expect(() => parseSignalRegistry(file)).toThrow(message);
	});

	it("admits a non-commercial source with the clause and the licence status", () => {
		const file = registry();
		inPolicy(NWS, {
			...RESTRICTED,
			commercialLicence: "available",
			commercialLicenceUrl: "https://example.com/licence",
		})(file);

		expect(() => parseSignalRegistry(file)).not.toThrow();
	});

	it.each([
		["0 * * * *", 30, 500, true],
		["0 6 * * *", 30, 500, false],
		["7 15 * * 1-5", 30, 30, false],
		["0 * * * *", 30, undefined, false],
	])(
		"checks schedule %s (%i requests) against quota %s",
		(schedule, count, quota, refused) => {
			const file = registry();
			const source = sourceOf(file, "nws-kansas-wheat-belt");
			source.schedule = schedule;
			source.requests = Array.from({ length: count }, () => source.requests[0]);
			source.accessPolicy.maxRequestsPerDay = quota;

			const check = () => parseSignalRegistry(file);
			if (refused) {
				expect(check).toThrow(
					/sends 720 requests a day.*maxRequestsPerDay 500/
				);
			} else {
				expect(check).not.toThrow();
			}
		}
	);

	it("reports every problem at once", () => {
		const file = registry();
		sourceOf(file, "wikipedia-pageviews").adapter = "reddit";
		sourceOf(file, "wikipedia-pageviews").schedule = "every hour";

		expect(() => parseSignalRegistry(file)).toThrow(
			/unknown adapter reddit; .*invalid schedule/
		);
	});

	it.each([
		[
			"a selector without criterion",
			{ select: {} },
			"selector without criterion",
		],
		[
			"a selector matching nothing",
			{ select: { sector: "utilities" } },
			"template 0: selector matches no asset",
		],
		[
			"an unknown asset in the selector",
			{ select: { assetIds: ["BTC", "DOGE"] } },
			"template 0: unknown asset DOGE",
		],
		[
			"an unknown hole",
			{ url: "https://wikimedia.org/?x={asset.figi}" },
			"unknown or misplaced hole",
		],
		[
			"a hole in the host",
			{ url: "https://{asset.alias.wikipedia}.example.org/{date-1}" },
			"unknown or misplaced hole",
		],
		[
			"an asset without the alias",
			{ select: { assetIds: ["BTC", "AAPL"] } },
			"template 0: asset AAPL has no alias.wikipedia",
		],
		[
			"a dimension not applicable to a selected asset",
			{
				select: { sector: "sovereign_debt" },
				url: "https://wikimedia.org/{date-1}",
			},
			"template 0: social not applicable to asset EA_AAA_10Y",
		],
	])("refuses a template with %s", (_label, patch, message) => {
		const file = registry();
		delete assetOf(file, "AAPL").aliases.wikipedia;
		Object.assign(sourceOf(file, WIKI).templates[0], patch);

		expect(() => parseSignalRegistry(file)).toThrow(message);
	});

	it("accepts {year} in a template as in a request", () => {
		const file = registry();
		sourceOf(file, "wikipedia-pageviews").templates[0].url += "?y={year}";

		expect(() => parseSignalRegistry(file)).not.toThrow();
	});

	it("reports several template problems together", () => {
		const file = registry();
		delete assetOf(file, "AAPL").aliases.wikipedia;
		const { templates } = sourceOf(file, "wikipedia-pageviews");
		templates.push({ ...templates[0], select: { sector: "utilities" } });
		templates.push({ ...templates[0], select: { assetIds: ["AAPL"] } });

		expect(() => parseSignalRegistry(file)).toThrow(
			/matches no asset; .*asset AAPL has no alias.wikipedia/
		);
	});

	it("unfolds the templates into the former requests, url-encoded", () => {
		const request = (source: string) =>
			SIGNAL_REGISTRY.sources.find((s) => s.id === source)?.requests;
		const wiki = (title: string, assetId: string) => ({
			subject: { assetId },
			dimension: "social",
			url: `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${title}/daily/{date-8}/{date-1}`,
			params: {},
		});

		expect(request("wikipedia-pageviews")).toEqual([
			wiki("Bitcoin", "BTC"),
			wiki("Ethereum", "ETH"),
			wiki("Apple%20Inc.", "AAPL"),
			wiki("Microsoft", "MSFT"),
			wiki("JPMorgan%20Chase", "JPM"),
			wiki("ExxonMobil", "XOM"),
			wiki("Johnson%20%26%20Johnson", "JNJ"),
		]);
		const eps = (assetId: string, cik: string) => ({
			subject: { assetId },
			dimension: "fundamental",
			url: `https://data.sec.gov/api/xbrl/companyconcept/CIK${cik}/us-gaap/EarningsPerShareDiluted.json`,
			params: {},
		});
		expect(request("sec-edgar-eps-diluted")).toEqual([
			eps("AAPL", "0000320193"),
			eps("MSFT", "0000789019"),
			eps("JPM", "0000019617"),
			eps("XOM", "0000034088"),
			eps("JNJ", "0000200406"),
		]);

		const file = registry();
		assetOf(file, "BTC").aliases.wikipedia = "AC/DC?a b";
		const loaded = parseSignalRegistry(file);
		expect(
			loaded.sources.find((s) => s.id === "wikipedia-pageviews")?.requests[0]
				.url
		).toContain("/user/AC%2FDC%3Fa%20b/daily/");
	});

	it.each([
		[
			"another schema version",
			(file: any) => Object.assign(file, { schemaVersion: 2 }),
			/"schemaVersion"/,
		],
		[
			"a URL in clear",
			inRequest(NWS, { url: "http://api.weather.gov/stations/KHUT" }),
			/Invalid URL/,
		],
		[
			"a dimension outside the schema (real estate is an asset type)",
			inRequest(ECB, { dimension: "real_estate" }),
			/"dimension"/,
		],
		[
			"an asset type outside the schema (commodities go through a proxy)",
			inAsset("WHEAT", { assetType: "commodity" }),
			/"assetType"/,
		],
		[
			"an identifier scheme the asset type does not use",
			inAsset("BTC", { identifier: { scheme: "insee", code: "75056" } }),
			/identifier scheme unused/,
		],
		[
			"a dimension listed twice for an asset",
			(file: any) => assetOf(file, "BTC").applicableDimensions.push("market"),
			/dimension listed twice/,
		],
		[
			"a request without dimension",
			inRequest(ECB, { dimension: undefined }),
			/"dimension"/,
		],
		[
			"a source that covers nothing",
			inSource(WIKI, { covers: [] }),
			/"covers"/,
		],
		[
			"a reliability above 1",
			inSource(WIKI, { reliabilityScore: 1.5 }),
			/reliabilityScore/,
		],
		[
			"a subject naming both an asset and a sector",
			inRequest(ECB, { subject: { assetId: "BTC", sector: "crypto" } }),
			/invalid_union/,
		],
		[
			"non-commercial terms without the clause read or the licence status",
			inPolicy(NWS, { terms: "non-commercial" }),
			/need the clause read/,
		],
		[
			"non-commercial terms with an available licence but no URL",
			inPolicy(NWS, { ...RESTRICTED, commercialLicence: "available" }),
			/needs its URL/,
		],
		[
			"a commercial licence on free-for-any-use terms",
			inPolicy(NWS, { commercialLicence: "unknown" }),
			/only applies to non-commercial/,
		],
		[
			"terms outside the three classes",
			inPolicy(NWS, { terms: "paid" }),
			/"terms"/,
		],
		[
			"attribution terms without the credit to give",
			inPolicy(ECB, { attribution: undefined }),
			/need the credit to give/,
		],
		[
			"a key variable outside SIGNAL_KEY_",
			inPolicy(ECB, { auth: { ...KEY_AUTH, env: "PATH" } }),
			/must match pattern/,
		],
		[
			"a key variable shared by two sources",
			(file: any) => {
				inPolicy(ECB, { auth: KEY_AUTH })(file);
				inPolicy(WIKI, { auth: KEY_AUTH })(file);
			},
			/used by two sources/,
		],
		["a source that needs a key", inPolicy(ECB, { auth: "api_key" }), /"auth"/],
		[
			"no request rate",
			inPolicy(ECB, { maxRequestsPerMinute: 0 }),
			/maxRequestsPerMinute/,
		],
		[
			"a source without terms of use",
			inSource(WIKI, { accessPolicy: undefined }),
			/"accessPolicy"/,
		],
	])("refuses %s (schema)", (_label, breakIt, expected) => {
		const file = registry();
		breakIt(file);

		expect(() => parseSignalRegistry(file)).toThrow(expected);
	});
});

describe("signal registry — freshness threshold", () => {
	it("refuses a schedule it cannot read unless maxAgeSeconds is given", () => {
		const file = registry();
		sourceOf(file, file.sources[0].id).schedule = "0 9 * * mon";

		expect(() => parseSignalRegistry(file)).toThrow(/unreadable/);

		file.sources[0].maxAgeSeconds = 86_400 * 30;

		expect(() => parseSignalRegistry(file)).not.toThrow();
	});
});

describe("signal registry — economic areas", () => {
	it("gives an area request to the assets listing the area, and refuses a signal without or with two subjects", () => {
		const file = registry();
		assetOf(file, "EA_AAA_10Y").areas = ["EA"];
		sourceOf(file, "ecb-aaa-yield-10y").requests[0].subject = { area: "EA" };

		expect(() => parseSignalRegistry(file)).not.toThrow();

		const signal = {
			id: "a".repeat(64),
			schemaVersion: 1,
			sourceId: "ecb-aaa-yield-10y",
			dimension: "legal",
			assetId: null,
			sector: null,
			area: null,
			observedAt: "2026-11-04T12:40:00.000Z",
			ingestedAt: "2026-11-04T13:00:00.000Z",
			confidenceScore: 0.9,
			payload: { metric: "m", value: 1, unit: "u", jurisdiction: "EU" },
		};
		expect(Signal.safeParse({ ...signal, area: "EA" }).success).toBe(true);
		expect(Signal.safeParse(signal).success).toBe(false);
	});
});

describe("signal registry — file outside the image (SIGNAL_REGISTRY_FILE)", () => {
	const write = (content: string) => {
		const path = join(mkdtempSync(join(tmpdir(), "registry-")), "r.json");
		writeFileSync(path, content);
		return path;
	};

	it("reads the mounted file instead of the bundled one", () => {
		const file = registry();
		file.assets.push({ ...assetOf(file, "WHEAT"), id: "MOUNTED" });
		expect(
			loadSignalRegistry(write(JSON.stringify(file))).assets.has("MOUNTED")
		).toBe(true);
	});

	it("keeps the bundled registry when the variable is unset", () => {
		expect(loadSignalRegistry(undefined).assets.has("MOUNTED")).toBe(false);
	});

	it("refuses a mounted file that does not pass the checks", () => {
		const file = registry();
		sourceOf(file, file.sources[0].id).schedule = "not a cron";
		expect(() => loadSignalRegistry(write(JSON.stringify(file)))).toThrow(
			"Invalid signal registry"
		);
		expect(() => loadSignalRegistry(write("{"))).toThrow();
	});
});
