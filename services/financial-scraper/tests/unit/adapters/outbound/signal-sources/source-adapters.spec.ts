import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { PAYLOADS } from "@trading-model/contracts/wire/signals";
import { CFTC_COT_LEGACY } from "../../../../../src/adapters/outbound/signal-sources/cftc-cot-legacy";
import { COURTLISTENER_DOCKETS } from "../../../../../src/adapters/outbound/signal-sources/courtlistener-dockets";
import { DVF_COMMUNE_SALES } from "../../../../../src/adapters/outbound/signal-sources/dvf-commune-sales";
import { ECB_SDMX_SERIES } from "../../../../../src/adapters/outbound/signal-sources/ecb-sdmx-series";
import { EIA_OPEN_DATA } from "../../../../../src/adapters/outbound/signal-sources/eia-open-data";
import { EUROSTAT_JSONSTAT } from "../../../../../src/adapters/outbound/signal-sources/eurostat-jsonstat";
import { FEDERAL_REGISTER_DAILY } from "../../../../../src/adapters/outbound/signal-sources/federal-register-daily";
import { FRED_SERIES_OBSERVATIONS } from "../../../../../src/adapters/outbound/signal-sources/fred-series-observations";
import { NASA_POWER_DAILY } from "../../../../../src/adapters/outbound/signal-sources/nasa-power-daily";
import { NWS_LATEST_OBSERVATION } from "../../../../../src/adapters/outbound/signal-sources/nws-latest-observation";
import { RSS } from "../../../../../src/adapters/outbound/signal-sources/rss";
import { SEC_EDGAR_COMPANY_CONCEPT } from "../../../../../src/adapters/outbound/signal-sources/sec-edgar-company-concept";
import { TREASURY_PAR_YIELD_CURVE } from "../../../../../src/adapters/outbound/signal-sources/treasury-par-yield-curve";
import { TWELVEDATA_DAILY_PRICES } from "../../../../../src/adapters/outbound/signal-sources/twelvedata-daily-prices";
import { WIKIMEDIA_PAGEVIEWS } from "../../../../../src/adapters/outbound/signal-sources/wikimedia-pageviews";
import { enrich } from "../../../../../src/domain/enrichment";
import {
	InvalidPayloadError,
	type SourceAdapter,
} from "../../../../../src/domain/ports/signal-source.port";

/**
 * Payloads as the sources sent them on 2026-11-04 (ECB Data Portal,
 * api.weather.gov, Wikimedia Analytics API, SEC EDGAR). The SEC one keeps 3
 * of the 341 facts of Apple's diluted EPS.
 */
function fixture(name: string): any {
	return JSON.parse(
		readFileSync(
			join(__dirname, "../../../../fixtures/signal-sources", `${name}.json`),
			"utf8"
		)
	);
}

const NO_PARAMS = { params: {} };

/** The observations of a payload, each checked against its dimension's schema as the collector does. */
function normalize(
	adapter: SourceAdapter,
	payload: unknown,
	params: Record<string, string> = {}
) {
	const observations = adapter.normalize(payload, { params });
	expect(observations.length).toBeGreaterThan(0);
	for (const { payload: canonical } of observations) {
		expect(PAYLOADS[adapter.dimensions[0]].safeParse(canonical).error).toBe(
			undefined
		);
	}
	return observations;
}

describe("SOURCE_ADAPTERS", () => {
	it.each([
		// Veterans Day (Wednesday 11 Nov) delays the report to Thursday 10:30 EST.
		[EIA_OPEN_DATA, fixture("eia-open-data"), "2026-11-12T15:30:00Z"],
		// 2026-11-03 is a Tuesday: released Friday 6 Nov 15:30 EST = 20:30Z.
		[CFTC_COT_LEGACY, fixture("cftc-cot-legacy"), "2026-11-06T20:30:00Z"],
	] as const)(
		"%#: never dates a late report before the collection window, keeps an on-time one",
		(adapter, body, release) => {
			const published = Date.parse(release);
			const late = published + 14 * 86_400_000;
			const at = (ingestedAt: number) =>
				adapter.normalize(body, { params: { metric: "m" }, ingestedAt })[0]
					.observedAt;

			expect(at(published + 600_000)).toBe(published);
			expect(at(late)).toBe(late - 3_600_000);
		}
	);
});

describe("fred-series-observations", () => {
	const params = {
		metric: "unemployment_rate",
		area: "US",
		unit: "percent",
		period: "month",
		series: "UNRATE",
	};

	it('keeps one signal per vintage, stamped at the end of its vintage day, and skips "."', () => {
		const observations = normalize(
			FRED_SERIES_OBSERVATIONS,
			fixture("fred-unrate"),
			params
		);
		expect(observations.map((o) => [o.key, o.payload.value])).toEqual([
			["2026-09-01@2026-10-03", 4.3],
			["2026-09-01@2026-11-07", 4.4],
		]);
		expect(observations[1]).toMatchObject({
			observedAt: Date.parse("2026-11-08"),
			payload: { period: { start: "2026-09-01", end: "2026-09-30" } },
		});
	});

	it("never dates a vintage after its collection", () => {
		const ingestedAt = Date.parse("2026-11-07T12:00:00Z");
		const observations = FRED_SERIES_OBSERVATIONS.normalize(
			fixture("fred-unrate"),
			{ params, ingestedAt }
		);
		expect(observations.map((o) => o.observedAt)).toEqual([
			Date.parse("2026-10-04"),
			ingestedAt,
		]);
	});
});

describe("ecb-sdmx-series", () => {
	const params = { metric: "spot_rate_10y" };

	it("reads each day of the series, without observedAt (no release time)", () => {
		const observations = normalize(
			ECB_SDMX_SERIES,
			fixture("ecb-sdmx-series"),
			params
		);

		expect(observations[4]).toEqual({
			key: "2026-11-03",
			payload: {
				metric: "spot_rate_10y",
				value: 3.3466052064,
				unit: "Percent per annum",
				period: { start: "2026-11-03", end: "2026-11-03" },
				details: { series: "B.U2.EUR.4F.G_N_A.SV_C_YM.SR_10Y" },
			},
		});
	});

	it("leaves out a day without value", () => {
		const payload = fixture("ecb-sdmx-series");
		const [series] = Object.values<any>(payload.dataSets[0].series);
		series.observations["0"][0] = null;

		const observations = ECB_SDMX_SERIES.normalize(payload, { params });

		expect(observations.map((o) => o.key)).not.toContain("2026-10-28");
	});
});

describe("sec-edgar-company-concept", () => {
	it("observes each fact when its filing day is over, not at the end of its period", () => {
		const observations = normalize(
			SEC_EDGAR_COMPANY_CONCEPT,
			fixture("sec-edgar-company-concept")
		);

		expect(observations).toHaveLength(3);
		expect(observations[0]).toEqual({
			key: "0000320193-24-000123|2023-10-01|2024-09-28|USD/shares",
			// Filed 2024-11-01 (US Eastern): public by 05:00 UTC the next day.
			observedAt: Date.parse("2024-11-02T05:00:00Z"),
			payload: {
				metric: "us-gaap:EarningsPerShareDiluted",
				value: 6.08,
				unit: "USD/shares",
				period: { start: "2023-10-01", end: "2024-09-28" },
				filing: {
					form: "10-K",
					id: "0000320193-24-000123",
					fiscalYear: 2024,
					fiscalPeriod: "FY",
				},
				details: { frame: null },
			},
		});
	});
});

describe("nws-latest-observation", () => {
	it("reads each requested variable the station reported, where and when it was measured, never as observedAt", () => {
		const observations = normalize(
			NWS_LATEST_OBSERVATION,
			fixture("nws-latest-observation"),
			{
				variables:
					"temperature,relativeHumidity,precipitationLastHour,precipitationLast3Hours",
			}
		);

		// precipitationLastHour is not in the report, precipitationLast3Hours has no value.
		expect(observations.map((o) => o.payload.metric)).toEqual([
			"temperature",
			"relativeHumidity",
		]);
		expect(observations[0]).toEqual({
			key: String(Date.parse("2026-11-04T12:40:00Z")),
			payload: {
				metric: "temperature",
				value: 4,
				unit: "wmoUnit:degC",
				location: { latitude: 38.07, longitude: -97.87, name: "KHUT" },
				details: {
					qualityControl: "V",
					measuredAt: "2026-11-04T12:40:00+00:00",
				},
			},
		});
	});
});

describe("wikimedia-pageviews", () => {
	it("reads each counted day, without observedAt (no release time)", () => {
		const observations = normalize(
			WIKIMEDIA_PAGEVIEWS,
			fixture("wikimedia-pageviews")
		);

		expect(observations).toHaveLength(8);
		expect(observations[7]).toEqual({
			key: "2026-11-03",
			payload: {
				metric: "pageviews",
				value: 3751,
				unit: "views",
				platform: "en.wikipedia",
				topic: "Bitcoin",
				period: { start: "2026-11-03", end: "2026-11-03" },
			},
		});
	});
});

describe("eurostat-jsonstat", () => {
	it("reads a quarter whole, keeps the provisional flag, stamps the update time", () => {
		const observations = normalize(
			EUROSTAT_JSONSTAT,
			fixture("eurostat-house-price-index"),
			{ metric: "house_price_index", area: "FR" }
		);

		// The value is in the key: a revised value is a second signal.
		expect(observations.map((o) => o.key)).toEqual([
			"2025-Q4:127.46",
			"2026-Q1:126.56",
			"2026-Q2:125.54",
		]);
		expect(observations[2]).toEqual({
			key: "2026-Q2:125.54",
			observedAt: Date.parse("2026-10-01T11:00:00+0200"),
			payload: {
				metric: "house_price_index",
				value: 125.54,
				unit: "I15_Q",
				area: "FR",
				period: { start: "2026-04-01", end: "2026-06-30" },
				details: { flag: "p" },
			},
		});
	});

	it("reads a month, and leaves out a missing value", () => {
		const observations = normalize(
			EUROSTAT_JSONSTAT,
			fixture("eurostat-unemployment"),
			{ metric: "unemployment_rate", area: "DE" }
		);

		// The fixture has no value for 2026-10.
		expect(observations.map((o) => o.payload.period)).toEqual([
			{ start: "2026-07-01", end: "2026-07-31" },
			{ start: "2026-08-01", end: "2026-08-31" },
			{ start: "2026-09-01", end: "2026-09-30" },
		]);
	});
});

describe("federal-register-daily", () => {
	it("gives an explicit zero for a day without publication, stamped at the close of the day", () => {
		const observations = normalize(
			FEDERAL_REGISTER_DAILY,
			fixture("federal-register-daily"),
			{ metric: "documents_final_rules" }
		);

		expect(observations).toHaveLength(9);
		expect(observations[1]).toEqual({
			key: "2026-11-06",
			observedAt: Date.UTC(2026, 10, 7, 5),
			payload: {
				metric: "documents_final_rules",
				value: 1,
				unit: "documents",
				jurisdiction: "US",
			},
		});
		expect(observations[6].payload.value).toBe(0); // 2026-11-11, Veterans Day
	});
});

describe("eia-open-data", () => {
	it("reads the value and unit of a week, only the newest at the report time", () => {
		const [latest, previous] = normalize(
			EIA_OPEN_DATA,
			fixture("eia-open-data"),
			{ metric: "crude_oil_stocks" }
		);

		expect(latest.payload).toMatchObject({
			metric: "crude_oil_stocks",
			value: 414417,
			unit: "MBBL",
			details: { weekEnding: "2026-11-06" },
		});
		expect(previous.observedAt).toBeUndefined();
		expect(latest.key).toBe("2026-11-06|414417");
	});
	it("delays the report when 1 January falls in the following week", () => {
		const payload = {
			response: {
				data: [{ period: "2024-12-27", value: "1", units: "MBBL" }],
			},
		};
		const [{ observedAt }] = EIA_OPEN_DATA.normalize(payload, {
			params: { metric: "crude_oil_stocks" },
			ingestedAt: Date.parse("2025-01-02T16:00:00Z"),
		});
		expect(observedAt).toBe(Date.parse("2025-01-02T15:30:00Z"));
	});
	it("dates natural gas storage at the collection, its Thursday report is not the petroleum one", () => {
		const gas = Object.values(fixture("eia-open-data-series")).find(
			(body) =>
				(body as { response: { data: { units: string }[] } }).response.data[0]
					.units === "BCF"
		);

		const [{ observedAt }] = normalize(EIA_OPEN_DATA, gas, {
			metric: "natural_gas_storage",
		});

		expect(observedAt).toBeUndefined();
	});
});

describe("cftc-cot-legacy", () => {
	const rows = fixture("cftc-cot-legacy");
	const [row] = rows;

	it("nets the positions, keyed by the Tuesday", () => {
		const [funds, producers, openInterest] = normalize(CFTC_COT_LEGACY, rows);

		expect(funds.payload.value).toBe(
			Number(row.noncomm_positions_long_all) -
				Number(row.noncomm_positions_short_all)
		);
		expect(producers.payload.value).toBe(
			Number(row.comm_positions_long_all) - Number(row.comm_positions_short_all)
		);
		expect(openInterest.payload.value).toBe(Number(row.open_interest_all));
		expect(funds.key).toBe("2026-11-03");
	});
});

describe("dvf-commune-sales", () => {
	// Bordeaux 2025 (geo-dvf, 2026-11-16): 3 sales kept, 2 with several dwellings of different surfaces.
	const rows: Record<string, string>[] = fixture("dvf-commune-sales");
	const metrics = (payload: unknown) =>
		Object.fromEntries(
			normalize(DVF_COMMUNE_SALES, payload).map(({ payload: p }) => [
				p.metric,
				p,
			])
		);

	const extra = (type: string, count: number) =>
		Array.from({ length: count }, (_, i) => ({
			...rows[0],
			id_mutation: `2025-extra-${type}-${i}`,
			nature_mutation: "Vente",
			type_local: type,
			surface_reelle_bati: "50",
			valeur_fonciere: "200000",
		}));

	it("counts a multi-lot sale once and publishes no median under 11 sales", () => {
		const out = metrics(rows);

		expect(out.sales_count?.value).toBe(3);
		expect(out.median_price_per_m2_apartment).toBeUndefined();
		expect(out.median_price_per_m2_house).toBeUndefined();
		expect(out.sales_count?.details).toEqual({ excluded: 2 });
		expect(out.sales_count?.period).toEqual({
			start: "2025-01-01",
			end: "2025-12-31",
		});
	});

	it("publishes a median from 11 sales of its type, not from 10", () => {
		const out = metrics([...extra("Maison", 10), ...extra("Appartement", 11)]);

		expect(out.sales_count?.value).toBe(21);
		expect(out.median_price_per_m2_apartment?.value).toBe(4000);
		expect(out.median_price_per_m2_house).toBeUndefined();
	});
	it("leaks no field of an individual sale", () => {
		const text = JSON.stringify(DVF_COMMUNE_SALES.normalize(rows, NO_PARAMS));

		expect(text).not.toMatch(
			/2025-38|500000|370000|296850|valeur|adresse|parcelle/
		);
	});
});

describe("nasa-power-daily", () => {
	it("keeps the latest day with a value, skips fill values and absent variables", () => {
		const observations = normalize(
			NASA_POWER_DAILY,
			fixture("nasa-power-daily"),
			{
				name: "poltava-ua",
				variables: "T2M,PRECTOTCORR,GWETROOT,NOPE",
			}
		);

		expect(
			observations.map((o) => [
				o.payload.metric,
				o.payload.value,
				o.payload.unit,
			])
		).toEqual([
			["T2M", 3.15, "C"],
			["PRECTOTCORR", 1.33, "mm/day"],
			["GWETROOT", 0.54, "1"],
		]);
		expect(observations[0].key).toBe("poltava-ua-T2M-20261112");
		expect(observations[0].payload.details).toMatchObject({
			measuredAt: "2026-11-12",
		});
	});
});

describe("treasury-par-yield-curve", () => {
	it("gives one value per day for the requested maturity, keyed by the day", () => {
		const rows = fixture("treasury-par-yield-curve");
		const observations = normalize(TREASURY_PAR_YIELD_CURVE, rows, {
			column: "2 Yr",
			metric: "par_yield_2y",
		});

		expect(
			observations.map(({ key, payload }) => [key, payload.value])
		).toEqual(
			rows.map((row: any) => [
				row.Date.replace(/(\d+)\/(\d+)\/(\d+)/, "$3-$1-$2"),
				Number(row["2 Yr"]),
			])
		);
		expect(observations[0].payload).toMatchObject({
			unit: "percent",
			period: { start: observations[0].key, end: observations[0].key },
		});
	});
});

describe("twelvedata-daily-prices", () => {
	it("gives five metrics per session, keyed and dated by the session day", () => {
		const observations = normalize(
			TWELVEDATA_DAILY_PRICES,
			fixture("twelvedata-daily-prices")
		);

		expect(
			observations.map((o) => [o.payload.metric, o.payload.value])
		).toEqual([
			["open", 272],
			["high", 275.1],
			["low", 271.2],
			["close", 273.5],
			["volume", 48210000],
		]);
		expect(new Set(observations.map((o) => o.key))).toEqual(
			new Set(["2026-11-13"])
		);
		// Live and backfill date a bar alike: 21:00 UTC of its session day.
		expect(
			observations.every(
				(o) => o.observedAt === Date.parse("2026-11-13T21:00:00Z")
			)
		).toBe(true);
	});

	it("gives an empty page for a no-data answer, throws an HttpStatusError for a key error sent with HTTP 200 (the source is quarantined)", () => {
		const error = (code: number, message: string) =>
			TWELVEDATA_DAILY_PRICES.normalize(
				{ code, message, status: "error" },
				NO_PARAMS
			);

		expect(error(400, "No data is available on the specified dates.")).toEqual(
			[]
		);
		expect(() => error(401, "Invalid API key")).toThrow(
			expect.objectContaining({ name: "HttpStatusError", status: 401 })
		);
	});
});

describe("rss", () => {
	const url = "https://a.test/1";

	it.each([
		[
			"RSS 2.0",
			`<rss version="2.0"><channel><language>en</language><item><guid isPermaLink="false">g1</guid><link>${url}</link><title>Fed &amp; rates&#8217;</title><pubDate>Wed, 04 Nov 2026 12:00:00 GMT</pubDate></item></channel></rss>`,
		],
		[
			"Atom",
			`<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en"><entry><id>g1</id><link rel="self" href="https://a.test/self"/><link href="${url}"/><title type="html">Fed &amp; rates&#8217;</title><published>2026-11-04T12:00:00Z</published></entry></feed>`,
		],
	])("reads a %s item", (_format, xml) => {
		expect(RSS.normalizeDocuments(xml)).toEqual([
			{
				key: "g1",
				url,
				title: "Fed & rates\u2019",
				text: expect.stringContaining("Fed & rates"),
				publishedAt: "2026-11-04T12:00:00.000Z",
				contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
				language: "en",
			},
		]);
	});

	it("rejects a feed cut in the middle as an invalid payload", () => {
		expect(() =>
			RSS.normalizeDocuments('<rss version="2.0"><channel><item><ti')
		).toThrow(InvalidPayloadError);
	});

	it("reads the Federal Reserve feed, BOM and CDATA included", () => {
		const xml = readFileSync(
			join(
				__dirname,
				"../../../../fixtures/signal-sources/federal-reserve-press.xml"
			),
			"utf8"
		);
		const documents = RSS.normalizeDocuments(xml);
		expect(documents.map((doc) => doc.publishedAt)).toEqual([
			"2026-12-01T21:00:00.000Z",
			"2026-11-25T20:00:00.000Z",
		]);
		expect(documents[1]?.url).toBe(
			"https://www.federalreserve.gov/newsevents/pressreleases/bcreg20261125a.htm"
		);
	});

	it("reads a GDELT DOC 2.0 article list", () => {
		const xml = readFileSync(
			join(
				__dirname,
				"../../../../fixtures/signal-sources/gdelt-legal-news.xml"
			),
			"utf8"
		);
		// Real response truncated (2026-12-10): no weekday in pubDate, same article on several sites.
		const docs = RSS.normalizeDocuments(xml);
		expect(docs).toHaveLength(4);
		expect(docs[0]).toMatchObject({
			key: expect.stringContaining("dailyadvance.com/news/national/missouri"),
			publishedAt: "2026-12-10T23:45:00.000Z",
		});
	});

	it("reads the EUR-Lex feed: CELEX title, relative CELLAR guid, empty description", () => {
		const xml = readFileSync(
			join(__dirname, "../../../../fixtures/signal-sources/eurlex-oj-l.xml"),
			"utf8"
		);
		const [regulation] = RSS.normalizeDocuments(xml);
		expect(regulation).toMatchObject({
			key: "https://eur-lex.europa.eu/./legal-content/AUTO/?uri=CELLAR:d848c449-f370-11f1-a9c0-01aa75ed71a1",
			publishedAt: "2026-12-08T23:00:00.000Z",
			language: "en",
		});
		expect(regulation?.title).toMatch(/^CELEX:32026R2711: /);
	});

	it("reads a bare & in a title or link as text, keeping entities", () => {
		const xml = `<rss><channel><item><title>AT&T &amp; Fed &#38; Q&A</title><link>${url}?a=1&b=2</link></item></channel></rss>`;
		expect(RSS.normalizeDocuments(xml)).toMatchObject([
			{ title: "AT&T & Fed & Q&A", url: `${url}?a=1&b=2` },
		]);
	});

	it.each(["<html></html>", "<rss><channel><item>"])("refuses %s", (xml) => {
		expect(() => RSS.normalizeDocuments(xml)).toThrow();
	});

	it("drops an item without title, link or readable date, and reads a zoneless date in UTC", () => {
		const item = (inner: string) => `<item>${inner}</item>`;
		const xml = `<rss><channel>${[
			item(`<title></title><link>${url}</link>`),
			item("<title>no link</title>"),
			item(`<title>bad date</title><link>${url}</link><pubDate>soon</pubDate>`),
			item(
				`<title>ok</title><link>${url}</link><pubDate>Wed, 04 Nov 2026 12:00:00</pubDate>`
			),
		].join("")}</channel></rss>`;
		expect(RSS.normalizeDocuments(xml)).toMatchObject([
			{ title: "ok", publishedAt: "2026-11-04T12:00:00.000Z" },
		]);
	});
});

describe("courtlistener-dockets", () => {
	it("keeps the case id, court, filing date and nature of suit, never a party name", () => {
		const payload = {
			results: [
				{
					docket_id: 71234567,
					court_id: "nysd",
					dateFiled: "2026-12-08",
					suitNature: "850 Securities/Commodities",
					caseName: "Doe v. Acme Corp",
					party: ["John Doe", "Acme Corp"],
					docket_absolute_url: "/docket/71234567/doe-v-acme-corp/",
				},
				{
					docket_id: 71234568,
					court_id: "dcd",
					dateFiled: null,
					suitNature: "",
				},
			],
		};
		const documents = COURTLISTENER_DOCKETS.normalizeDocuments(payload);
		expect(documents.map(({ contentHash, text, ...doc }) => doc)).toEqual([
			{
				key: "71234567",
				url: "https://www.courtlistener.com/docket/71234567/",
				title: "nysd docket 71234567: 850 Securities/Commodities",
				publishedAt: "2026-12-08T00:00:00.000Z",
				language: "en",
			},
			{
				key: "71234568",
				url: "https://www.courtlistener.com/docket/71234568/",
				title: "dcd docket 71234568: unspecified",
				publishedAt: null,
				language: "en",
			},
		]);
		expect(JSON.stringify(documents)).not.toMatch(/Doe|Acme/);
		expect(enrich(documents[1].text, []).eventTypes).toEqual(["litigation"]);
	});
});
