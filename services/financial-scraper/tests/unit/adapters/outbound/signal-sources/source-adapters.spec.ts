import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { PAYLOADS } from "@trading-model/contracts/wire/signals";
import { CFTC_COT_LEGACY } from "../../../../../src/adapters/outbound/signal-sources/cftc-cot-legacy";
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

describe("SOURCE_ADAPTERS", () => {
	// The collector checks every payload against its dimension's schema.
	it.each([
		[ECB_SDMX_SERIES, "ecb-sdmx-series", { metric: "spot_rate_10y" }],
		[
			EUROSTAT_JSONSTAT,
			"eurostat-house-price-index",
			{ metric: "house_price_index", area: "FR" },
		],
		[CFTC_COT_LEGACY, "cftc-cot-legacy", {}],
		[TWELVEDATA_DAILY_PRICES, "twelvedata-daily-prices", {}],
		[DVF_COMMUNE_SALES, "dvf-commune-sales", {}],
		[SEC_EDGAR_COMPANY_CONCEPT, "sec-edgar-company-concept", {}],
		[
			NWS_LATEST_OBSERVATION,
			"nws-latest-observation",
			{ variables: "temperature,relativeHumidity" },
		],
		[
			NASA_POWER_DAILY,
			"nasa-power-daily",
			{ name: "poltava-ua", variables: "T2M,PRECTOTCORR" },
		],
		[
			TREASURY_PAR_YIELD_CURVE,
			"treasury-par-yield-curve",
			{ column: "10 Yr", metric: "par_yield_10y" },
		],
		[WIKIMEDIA_PAGEVIEWS, "wikimedia-pageviews", {}],
		[EIA_OPEN_DATA, "eia-open-data", { metric: "crude_oil_stocks" }],
		[
			FEDERAL_REGISTER_DAILY,
			"federal-register-daily",
			{ metric: "documents_final_rules" },
		],
	] as const)(
		"%#: writes the canonical payload of its dimension",
		(adapter, name, params) => {
			const observations = adapter.normalize(fixture(name), { params });

			expect(observations.length).toBeGreaterThan(0);
			for (const { payload } of observations) {
				expect(PAYLOADS[adapter.dimensions[0]].safeParse(payload).error).toBe(
					undefined
				);
			}
		}
	);
	it.each([
		[EIA_OPEN_DATA, fixture("eia-open-data"), "2026-11-12T15:30:00Z"],
		[
			CFTC_COT_LEGACY,
			fixture("cftc-cot-legacy").slice(0, 1),
			"2026-11-06T20:30:00Z",
		],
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
		const observations = FRED_SERIES_OBSERVATIONS.normalize(
			fixture("fred-unrate"),
			{ params }
		);
		expect(observations.map((o) => [o.key, o.payload.value])).toEqual([
			["2026-09-01@2026-10-03", 4.3],
			["2026-09-01@2026-11-07", 4.4],
		]);
		expect(observations[1]).toMatchObject({
			observedAt: Date.parse("2026-11-08"),
			payload: { period: { start: "2026-09-01", end: "2026-09-30" } },
		});
		for (const { payload } of observations) {
			expect(PAYLOADS.macro.safeParse(payload).success).toBe(true);
		}
	});
});

describe("ecb-sdmx-series", () => {
	const CONTEXT = { params: { metric: "spot_rate_10y" } };

	it("reads each day of the series, without observedAt (no release time)", () => {
		const observations = ECB_SDMX_SERIES.normalize(
			fixture("ecb-sdmx-series"),
			CONTEXT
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

		const observations = ECB_SDMX_SERIES.normalize(payload, CONTEXT);

		expect(observations.map((o) => o.key)).not.toContain("2026-10-28");
	});
});

describe("sec-edgar-company-concept", () => {
	it("observes each fact when its filing day is over, not at the end of its period", () => {
		const observations = SEC_EDGAR_COMPANY_CONCEPT.normalize(
			fixture("sec-edgar-company-concept"),
			NO_PARAMS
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
	const CONTEXT = {
		params: {
			variables:
				"temperature,relativeHumidity,precipitationLastHour,precipitationLast3Hours",
		},
	};

	it("reads each requested variable the station reported, where and when it was measured, never as observedAt", () => {
		const observations = NWS_LATEST_OBSERVATION.normalize(
			fixture("nws-latest-observation"),
			CONTEXT
		);

		const key = String(Date.parse("2026-11-04T12:40:00Z"));
		const details = {
			qualityControl: "V",
			measuredAt: "2026-11-04T12:40:00+00:00",
		};
		const location = { latitude: 38.07, longitude: -97.87, name: "KHUT" };
		// precipitationLastHour is not in the report, precipitationLast3Hours has no value.
		expect(observations).toEqual([
			{
				key,
				payload: {
					metric: "temperature",
					value: 4,
					unit: "wmoUnit:degC",
					location,
					details,
				},
			},
			{
				key,
				payload: {
					metric: "relativeHumidity",
					value: 93.195121939331,
					unit: "wmoUnit:percent",
					location,
					details,
				},
			},
		]);
	});
});

describe("wikimedia-pageviews", () => {
	it("reads each counted day, without observedAt (no release time)", () => {
		const observations = WIKIMEDIA_PAGEVIEWS.normalize(
			fixture("wikimedia-pageviews"),
			NO_PARAMS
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
	const hpi = { params: { metric: "house_price_index", area: "FR" } };

	it("reads a quarter whole, keeps the provisional flag, stamps the update time", () => {
		const observations = EUROSTAT_JSONSTAT.normalize(
			fixture("eurostat-house-price-index"),
			hpi
		);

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
		const observations = EUROSTAT_JSONSTAT.normalize(
			fixture("eurostat-unemployment"),
			{ params: { metric: "unemployment_rate", area: "DE" } }
		);

		// The fixture has no value for 2026-10.
		expect(observations.map((o) => o.payload.period)).toEqual([
			{ start: "2026-07-01", end: "2026-07-31" },
			{ start: "2026-08-01", end: "2026-08-31" },
			{ start: "2026-09-01", end: "2026-09-30" },
		]);
	});

	it("gives a revised value another key, so a second signal", () => {
		const payload = fixture("eurostat-hicp");
		payload.value["3"] = 3.9;

		const keys = EUROSTAT_JSONSTAT.normalize(payload, {
			params: { metric: "hicp_annual_rate", area: "FR" },
		}).map((o) => o.key);

		expect(keys).toContain("2026-10:3.9");
		expect(keys).not.toContain("2026-10:3.8");
	});
});

describe("federal-register-daily", () => {
	it("gives an explicit zero for a day without publication, stamped at the close of the day", () => {
		const observations = FEDERAL_REGISTER_DAILY.normalize(
			fixture("federal-register-daily"),
			{ params: { metric: "documents_final_rules" } }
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
	const crude = fixture("eia-open-data");
	const CONTEXT = { params: { metric: "crude_oil_stocks" } };

	it("reads the value and unit of a week, the newest at the report time", () => {
		const [latest, previous] = EIA_OPEN_DATA.normalize(crude, CONTEXT);

		expect(latest.payload).toMatchObject({
			metric: "crude_oil_stocks",
			value: 414417,
			unit: "MBBL",
			details: { weekEnding: "2026-11-06" },
		});
		// Veterans Day (Wednesday 11 Nov) delays the report to Thursday 10:30 EST.
		expect(latest.observedAt).toBe(Date.parse("2026-11-12T15:30:00Z"));
		expect(previous.observedAt).toBeUndefined();
		expect(latest.key).toBe("2026-11-06|414417");
	});
	it("dates natural gas storage at the collection, its Thursday report is not the petroleum one", () => {
		const gas = Object.values(fixture("eia-open-data-series")).find(
			(body) =>
				(body as { response: { data: { units: string }[] } }).response.data[0]
					.units === "BCF"
		);

		const [{ observedAt }] = EIA_OPEN_DATA.normalize(gas, {
			params: { metric: "natural_gas_storage" },
		});

		expect(observedAt).toBeUndefined();
	});
});

describe("cftc-cot-legacy", () => {
	const rows = fixture("cftc-cot-legacy");

	it("nets the positions and stamps the Friday release after the Tuesday", () => {
		const observations = CFTC_COT_LEGACY.normalize([rows[0]], NO_PARAMS);

		const [funds, producers, openInterest] = observations;
		expect(funds.payload.value).toBe(
			Number(rows[0].noncomm_positions_long_all) -
				Number(rows[0].noncomm_positions_short_all)
		);
		expect(producers.payload.value).toBe(
			Number(rows[0].comm_positions_long_all) -
				Number(rows[0].comm_positions_short_all)
		);
		expect(openInterest.payload.value).toBe(Number(rows[0].open_interest_all));
		// 2026-11-03 is a Tuesday: released Friday 6 Nov 15:30 EST = 20:30Z
		expect(funds.key).toBe("2026-11-03");
		expect(funds.observedAt).toBe(Date.parse("2026-11-06T20:30:00Z"));
	});
});

describe("dvf-commune-sales", () => {
	// Bordeaux 2025 (geo-dvf, 2026-11-16): 3 sales kept, 2 with several dwellings of different surfaces.
	const rows: Record<string, string>[] = fixture("dvf-commune-sales");
	const metrics = (payload: unknown) =>
		Object.fromEntries(
			DVF_COMMUNE_SALES.normalize(payload, NO_PARAMS).map(({ payload: p }) => [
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
		const observations = NASA_POWER_DAILY.normalize(
			fixture("nasa-power-daily"),
			{
				params: {
					name: "poltava-ua",
					variables: "T2M,PRECTOTCORR,GWETROOT,NOPE",
				},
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
	const rows = fixture("treasury-par-yield-curve");
	const context = (column: string) => ({
		params: { column, metric: "par_yield_2y" },
	});

	it("gives one value per day for the requested maturity, keyed by the day", () => {
		const observations = TREASURY_PAR_YIELD_CURVE.normalize(
			rows,
			context("2 Yr")
		);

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
		const observations = TWELVEDATA_DAILY_PRICES.normalize(
			fixture("twelvedata-daily-prices"),
			{ params: {}, ingestedAt: Date.parse("2026-11-14T01:30:00Z") }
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

	it("gives an empty page for a no-data answer", () => {
		const body = {
			code: 400,
			message: "No data is available on the specified dates.",
			status: "error",
		};

		expect(TWELVEDATA_DAILY_PRICES.normalize(body, NO_PARAMS)).toEqual([]);
	});

	it("throws an HttpStatusError for a key error sent with HTTP 200, so the source is quarantined", () => {
		const body = { code: 401, message: "Invalid API key", status: "error" };

		expect(() => TWELVEDATA_DAILY_PRICES.normalize(body, NO_PARAMS)).toThrow(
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
				publishedAt: "2026-11-04T12:00:00.000Z",
				contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
				language: "en",
			},
		]);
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

	it.each([
		"<html></html>",
		`<rss><channel><item><title></title><link>${url}</link></item></channel></rss>`,
	])("refuses %s", (xml) => {
		expect(() => RSS.normalizeDocuments(xml)).toThrow();
	});
});
