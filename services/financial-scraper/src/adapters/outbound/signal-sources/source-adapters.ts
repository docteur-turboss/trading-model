import type {
	DocumentAdapter,
	SourceAdapter,
} from "../../../domain/ports/signal-source.port";
import { CFTC_COT_LEGACY } from "./cftc-cot-legacy";
import { COURTLISTENER_DOCKETS } from "./courtlistener-dockets";
import { DVF_COMMUNE_SALES } from "./dvf-commune-sales";
import { ECB_SDMX_SERIES } from "./ecb-sdmx-series";
import { EIA_OPEN_DATA } from "./eia-open-data";
import { EUROSTAT_JSONSTAT } from "./eurostat-jsonstat";
import { FEDERAL_REGISTER_DAILY } from "./federal-register-daily";
import { FRED_SERIES_OBSERVATIONS } from "./fred-series-observations";
import { NASA_POWER_DAILY } from "./nasa-power-daily";
import { NWS_LATEST_OBSERVATION } from "./nws-latest-observation";
import { RSS } from "./rss";
import { SEC_EDGAR_COMPANY_CONCEPT } from "./sec-edgar-company-concept";
import { TREASURY_PAR_YIELD_CURVE } from "./treasury-par-yield-curve";
import { TWELVEDATA_DAILY_PRICES } from "./twelvedata-daily-prices";
import { WIKIMEDIA_PAGEVIEWS } from "./wikimedia-pageviews";

type Adapter = SourceAdapter | DocumentAdapter;

export const SOURCE_ADAPTERS = new Map<string, Adapter>([
	["rss", RSS],
	["cftc-cot-legacy", CFTC_COT_LEGACY],
	["courtlistener-dockets", COURTLISTENER_DOCKETS],
	["dvf-commune-sales", DVF_COMMUNE_SALES],
	["ecb-sdmx-series", ECB_SDMX_SERIES],
	["eia-open-data", EIA_OPEN_DATA],
	["eurostat-jsonstat", EUROSTAT_JSONSTAT],
	["sec-edgar-company-concept", SEC_EDGAR_COMPANY_CONCEPT],
	["fred-series-observations", FRED_SERIES_OBSERVATIONS],
	["federal-register-daily", FEDERAL_REGISTER_DAILY],
	["nasa-power-daily", NASA_POWER_DAILY],
	["nws-latest-observation", NWS_LATEST_OBSERVATION],
	["treasury-par-yield-curve", TREASURY_PAR_YIELD_CURVE],
	["twelvedata-daily-prices", TWELVEDATA_DAILY_PRICES],
	["wikimedia-pageviews", WIKIMEDIA_PAGEVIEWS],
]);
