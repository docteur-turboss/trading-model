# financial-scraper — Financial Data Collector

Collects Binance market data into MySQL and serves it over REST; also collects the signals of every dimension declared in its source registry ([Signals](#signals-adr-0036), ADR-0036).

## General Information

| Property         | Value                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| Service name     | `financial-scraper`                                                                                    |
| Port (host)      | `8445`                                                                                                         |
| Port (container) | `3000`                                                                                                         |
| Dependencies     | [`package.json`](../../services/financial-scraper/package.json), MySQL, Binance API |

## REST Endpoints

All market data endpoints are **GET**, return one bounded **page** (ADR-0054), and answer
400 with `{ "error": "Validation failed", "details": [...] }` on an invalid
parameter. Their parameters and responses are declared in
`src/adapters/inbound/http/api-routes.ts` (`SCRAPER_API`, ADR-0021) and
in the OpenAPI of `bun run api:write`, under the service prefix
`financial-scraper` of the gateway API (v2).

Every answer is bounded (ADR-0054). Query parameters:

| Parameter | Routes | Meaning |
| --------- | ------ | ------- |
| `limit` | tickers, candles | rows per answer, 1 to 5000, default 500 |
| `after` | tickers, candles | `nextCursor` of the previous page (opaque) |
| `from`, `to` | tickers, candles | optional window on `timestamp`, ISO dates, `[from, to)` |

Tickers and candles answer `{ "rows": [...], "nextCursor": "..." | null,
"truncated": boolean }`, rows oldest first (ties in insertion order); follow
`nextCursor` as `after` until it is `null`. The signals route is described in [Signals](#signals-adr-0036).

Order books (ADR-0053): the collector writes each snapshot to `market_order_books`;
read by the service-to-service route
`GET /v2/order-books/symbols/:symbol?from&to&limit` (ADR-0099, never public). No process keeps them in memory.

Trades (ADR-0099, issue #4204): individual trades are not stored. Each cycle reads the
Binance aggregate trades (`/api/v3/aggTrades`, weight 4 a page of 1000, at most 10 pages)
of the last 3 closed minutes and upserts one row per minute holding a trade into
`market_trade_bars`: trade count, volume, taker buy volume, largest trade (base asset).
Read by the service-to-service route `GET /v2/trade-bars/symbols/:symbol?from&to&limit`
(never public). A stop longer than 3 minutes leaves a gap: there is no backfill, and the
history starts with the collection.

## MySQL Tables

Market data goes to `market_candles`, `market_tickers`, `market_order_books` (ADR-0053) and `market_trade_bars` (ADR-0099); `signals` holds the signals of every dimension ([Signals](#signals-adr-0036)). `market_trades` is no longer collected, read or purged (issue #2693); migration `016_drop_market_trades` drops it (ADR-0040).

See [`docs/architecture/databases.md`](../architecture/databases.md#mysql--financial-scraper) for the column definitions, keys and indexes.

## Background Jobs (Scheduled Tasks)

A `node-cron` cycle (`ScrapeCronOrchestrator`) fetches a snapshot of each symbol from `MarketDataSourcePort` (Binance, ADR-0026) and persists it. Nothing is published on the bus (ADR-0078). A snapshot holds 4 data types:

1. **Candlesticks** (OHLCV candles)
2. **Order Book Snapshot** (order book depth)
3. **24hr Ticker Stats** (24h statistics)
4. **Trade bars** (per-minute aggregates of the trades)

- Every symbol is scraped in parallel each cycle; the Binance source fetches the 4 data types in parallel
- Failures stay where they happen: a symbol that fails does not stop the others (`fs_symbols_failed_total{symbol}`, born at 0 for every tracked symbol; one error log per failed scrape), and an endpoint that fails only leaves its data type out of the snapshot (`fs_snapshot_parts_failed_total{part}`): an order book error does not cost the candles. So does a payload that cannot be normalized. The symbol fails only when all 4 endpoints fail, so it can succeed with no candle: alert `SymbolMarketDataStale` reads `fs_candles_persisted_total{symbol}` (born at 0) and names a symbol with no candle persisted for 15 min, whatever the cause
- Candles are fetched from a per-symbol cursor (`startTime` = close of the last persisted candle + 1 ms), so each cycle persists only the candles closed since the previous one and catches up after an outage. The cursor lives in memory: the first cycle of a process starts it at the open time of the newest candle of the series in MySQL (read once; MySQL down: the symbol fails, nothing is persisted for it, read again next cycle), so a stop of any length is caught up 1000 candles per cycle; the candle read again is absorbed by the upserts and the trainer

### Rate Limiting

- Algorithm: **Token Bucket** — respects Binance API weight costs per endpoint
- Retries: network errors, 408 and 5xx only, **exponential backoff** (up to 5 retries, 300ms–10s, within 45 s)
- 429, 418, 403 and 451 are never retried: they quarantine the source at once (no call until `Retry-After` or a doubling backoff), see [runbook](../operations/runbooks/runbook-market-data-stale.md)

## Signals (ADR-0036)

A signal is one observation about an asset or a whole sector, in one
dimension (`market`, `fundamental`, `social`, `contextual`, `legal`, `macro`).
Schema v1, the model of the design note's §1: `src/domain/signals.ts`
(`SIGNAL_SCHEMA_VERSION`).

- **Asset**: `assetType` (`crypto`, `equity`, `bond`, `real_estate`, `etf`,
  `commodity_proxy`), a polymorphic `identifier` (`ticker` with an optional
  exchange MIC, `isin`, `contract`, `insee`, `series`), the
  `applicableDimensions` (signals of other dimensions are neither collected nor
  served for it) and its `sector`.
- **History** (optional `history` of a source: `url` with `{from}`/`{to}`, `pageDays`): read by the `signal-backfill` command, see [the runbook](../operations/runbooks/runbook-market-data-stale.md#backfill-a-signal-sources-history).
- **Source**: `covers` (the
  (asset type, dimension) pairs it can feed), `accessPolicy`,
  `reliabilityScore`, an adapter, a cron `schedule` and its requests (subject
  `assetId`, `sector` or `area`, `dimension`, HTTPS URL, adapter `params`). A URL may
  hold `{date-N}`: the UTC date N days before the collection, as YYYYMMDD (`{date-N:iso}`: YYYY-MM-DD); `{year}`: its UTC year.
- **Signal**: an envelope (`sourceId`, `dimension`, `assetId`, `sector` or `area`,
  `observedAt`, `ingestedAt`, `confidenceScore`) and the canonical `payload` of
  its dimension: a measure (`metric`, `value`, `unit`, optional `details`) plus
  `period` (market, optional), `period` and `filing` (fundamental), `platform`,
  `topic` and `period` (social), `location` (contextual), `jurisdiction`
  (legal), `area` and `period` (macro).

**Sources** are declared in `src/config/signal-registry.json` (assets and
sources), checked at startup: a broken registry stops the service. Deployed
pods read the same repository file from `SIGNAL_REGISTRY_FILE` (K8s ConfigMap
`financial-scraper-signal-registry`, compose bind mount), so an asset or source
of a known format ships with a deploy, without a new image (issue #1308). A
request's dimension must be covered by its source for the asset type of its
subject, apply to that asset, and be written by the adapter.

Every source must be free, ranked by its terms (ADR-0075, rules in AGENTS.md).
A `non-commercial` source carries `restrictions` (clause read, with date) and
`commercialLicence` (`available` with `commercialLicenceUrl`, `unavailable`,
`unknown`); the other terms refuse both. `termsUrl` points to the terms read;
`auth` is `none`, or `api_key` with the `SIGNAL_KEY_*` variable holding the key (FRED, EIA, Twelve Data), and `maxRequestsPerMinute` spaces the requests. The gauge
`fs_signal_sources{terms,commercial_licence}` and a startup log name the
`non-commercial` sources. Terms of each provider: [third-party-dpas.md](../compliance/third-party-dpas.md#signal-sources-adr-0036).

| Source id | Dimension | Subject | Schedule | Metrics | Terms (rank; commercial licence) |
| --- | --- | --- | --- | --- | --- |
| `ecb-aaa-yield-10y` | market | `EA_AAA_{2,10,30}Y` (bond) | daily 15:07 UTC, weekdays (after the ECB release) | `spot_rate_{2,10,30}y` | attribution: "Source: ECB statistics" (1) |
| `treasury-par-yield-curve` | market | `US_TREASURY_{2,10,30}Y` (bond) | weekdays 21:17-23:17 UTC (CSV of the year, one row per business day) | `par_yield_{2,10,30}y` (percent) | public domain (1) |
| `ecb-hicp-annual-rate` | macro | area `EA` | daily 11:17 UTC (HICP is monthly) | `hicp_annual_rate` | attribution: "Source: ECB statistics" (1) |
| `ecb-deposit-facility-rate` | macro | area `EA` | weekdays 15:35 UTC (changes are irregular) | `deposit_facility_rate` | attribution: "Source: ECB statistics" (1) |
| `ecb-euro-reference-rates` | macro | area `EA` | weekdays 16:07 UTC (after the ECB release) | `eur_{usd,gbp,chf,jpy}_reference_rate` | attribution: "Source: ECB statistics" (1) |
| `fred-us-macro` | macro | area `US` (AAPL, MSFT, JPM, XOM, JNJ, WHEAT, GLD) | daily 13:47 UTC; key `SIGNAL_KEY_FRED`, 1000 requests a day declared (FRED sets none) | `DFF` fed funds rate (Board of Governors, daily; vintages asked from 2025-01-01, FRED refuses over 2000 vintage dates: move it to a later date before mid-2030, which re-keys the signals), `CPIAUCSL` CPI (BLS, monthly), `UNRATE` unemployment (BLS, monthly), `GDPC1` real GDP (BEA, quarterly); `observedAt` = end of the vintage day (`realtime_start`, UTC), a revision is a second signal. Left out: ICE BofA credit spreads (third-party copyright) | attribution: FRED notice (third-party series need the owner's permission) (1) |
| `sec-edgar-eps-diluted` | fundamental | `AAPL`, `MSFT`, `JPM`, `XOM`, `JNJ` | daily | `us-gaap:EarningsPerShareDiluted` | attribution: SEC (1) |
| `sec-edgar-revenue` | fundamental | equities with a `cik` alias | daily | `us-gaap:Revenues` (tags `Revenues`, `RevenueFromContractWithCustomerExcludingAssessedTax`, `SalesRevenueNet`) | attribution: SEC (1) |
| `sec-edgar-core-facts` | fundamental | equities with a `cik` alias | daily | `us-gaap:{OperatingIncomeLoss,NetIncomeLoss,Assets,Liabilities,StockholdersEquity,CashAndCashEquivalentsAtCarryingValue}`, `dei:EntityCommonStockSharesOutstanding` | attribution: SEC (1) |
| `cftc-cot-legacy` | market | `WHEAT` (contract 001602) | Mondays and Fridays, hourly 15:45-23:45 UTC | `net_position_funds`, `net_position_producers`, `open_interest`; `observedAt` = release 15:30 ET, 3 business days after the Tuesday | public domain, CFTC acknowledged (1) |
| `nws-kansas-wheat-belt` | contextual | sector `agriculture` | hourly (stations report once an hour) | `temperature`, `relativeHumidity`, `precipitationLast*` | public domain (1) |
| `nasa-power-crop-regions` | contextual | sector `agriculture` | daily (5 points: Beauce, Poltava, Mato Grosso, Rio Grande do Sul, Riverina) | `T2M`, `PRECTOTCORR`, `GWETROOT` (latest day with a value, observations only) | attribution (NASA POWER) (1) |
| `twelvedata-daily-prices` | market | equities, ETFs and the commodity proxy (`WHEAT`, alias `WEAT`) with a `twelvedata` alias | Tuesdays to Saturdays 01:30 UTC; key `SIGNAL_KEY_TWELVEDATA`, 8 requests a minute, 800 a day | `open`, `high`, `low`, `close` (split-adjusted, USD), `volume` (shares), ADR-0080 | non-commercial (2; available) |
| `wikipedia-pageviews` | social | `BTC`, `ETH`, `AAPL`, `MSFT`, `JPM`, `XOM`, `JNJ` | daily | `pageviews` | public domain (CC0) (1) |
| `eia-weekly-energy` | contextual | sector `energy` (`XLE`) | Wednesdays and Thursdays, hourly 14:35-22:35 UTC (report Wednesday 10:30 ET, Thursday after a holiday) | `crude_oil_stocks`, `gasoline_stocks`, `natural_gas_storage`, `crude_oil_production` (series `WCESTUS1`, `WGTSTUS1`, `NW2_EPG0_SWO_R48_BCF`, `WCRFPUS2`); key `SIGNAL_KEY_EIA` (query `api_key`), 500 requests a day (EIA documents no figure); `observedAt` = report time for the newest petroleum week only (gas: collection time, its report is Thursday); value in the key: a revision is a second signal | public domain, EIA acknowledged (1) |
| `dvf-commune-sales` | market | `BORDEAUX_RE`, `NANTES_RE`, `LILLE_RE`, `MONTPELLIER_RE` (INSEE communes) | Mondays 06:17 UTC (DVF is published twice a year, URL year `{year}`) | `sales_count`, `median_price_per_m2_apartment`, `median_price_per_m2_house`; per commune and year, one sale counted once; sales without price or surface, or with several dwellings of different surfaces, only in `details.excluded`; several dwelling rows of the same type and surface count as one dwelling (the file cannot tell two identical flats from one on two lots: about 1 % of kept sales on the 2025 files, price/m2 overstated for a real twin sale); a corrected value is a second signal; no sale-level field is stored | attribution: DGFiP / Etalab, Licence Ouverte 2.0 (1) |
| `eurostat-house-price-index`, `eurostat-hicp-inflation`, `eurostat-unemployment` | macro | areas `EA`, `FR`, `DE` (served to `PARIS_RE` through its `areas`) | daily 08:23-08:37 UTC | `house_price_index` (quarterly, `prc_hpi_q`), `hicp_annual_rate` (`prc_hicp_minr`), `unemployment_rate` (`une_rt_m`; area `EA` reads the fixed `EA21` composition, the only euro area code it publishes since 2026) | attribution: "Source: Eurostat" (1); `observedAt` = the dataset `updated` time, a revised value is a new signal, the Eurostat flag is in `details.flag` |
| `federal-register-documents` | legal | sectors `crypto` (SEC, CFTC), `technology` (FTC) | daily | `documents_final_rules`, `documents_proposed_rules`, `documents_notices` | public domain (1) |
| `federal-reserve-press-releases` | macro | area `US` | every 6 h (RSS 2.0) | none: documents in `signal_documents` (ADR-0084) | public domain, cite the Board (1) |
| `sec-litigation-releases` | legal | area `US` | every 6 h (RSS 2.0) | none: documents in `signal_documents` (ADR-0084) | public domain, cite the SEC |
| `courtlistener-dockets` | legal | area `US` | every 6 h (API v4 `search`, `type=d`, nature of suit 850 securities, filed in the last 14 days) | none: documents in `signal_documents` (ADR-0084); docket id, court, filing date, nature of suit only (no party name); key `SIGNAL_KEY_COURTLISTENER` (header `Authorization`, value `Token <key>`) | public domain, cite CourtListener |
| `gdelt-legal-news` | legal | area `US` | every 6 h (RSS 2.0); frequent 429 (measured 2026-12-10), a fetch failure until the next tick | none: documents in `signal_documents` (ADR-0084) | attribution: "Source: The GDELT Project" (1) |
| `eur-lex` | legal | area `EA` (euro area bonds) | every 6 h (RSS 2.0, feeds 162 and 165) | none: documents in `signal_documents` (ADR-0084) | metadata CC0, cite EUR-Lex |

After each feed, the stored documents give `news_count` (social) and `legal_event_count:litigation`
(legal) per asset and UTC day, source `document-aggregates`; a title seen again within 48 h counts once. The aggregates derive from the document sources above, whose credits apply.

EDGAR facts use `companyconcept`, one request per concept and company (10 per
company a day, under the 10 requests/s fair-access limit and `maxRequestsPerMinute`):
`companyfacts` answers several MB per company, past the 5 MB body cap. A concept a
company never reported answers 404: the EDGAR sources set `notFoundIsEmpty`, so a 404 is
`not_found` (no fact), not a fetch failure, and quarantines nothing. Units
stay as filed (`USD`, `USD/shares`, `shares`), never converted.

**Adding a source**: read its terms, then an entry in the registry. A new
payload format also needs an adapter in `src/adapters/outbound/signal-sources/`
(a Zod schema of the payload and a `normalize` function returning
observations) and its line in `SOURCE_ADAPTERS`. Nothing else changes.

**Collection** runs in the single financial-scraper pod (Deployment strategy
`Recreate`) only when `SIGNAL_COLLECTION_ENABLED` is `true` or `1` (default `true`) (CI turns it off): one cron
task per source, requests one after the other, an overlapping tick skipped.
Each request is fetched (GET; JSON, CSV or text as the source declares; 30 s timeout,
3 attempts on a timeout only: otherwise the next tick is the retry). A source is
quarantined at once on 401, 403 or `Retry-After`, after 3 failed ticks otherwise
(see runbook-market-data-stale). The answer is then
normalized by its adapter, checked against the schema and stored.
`fs_signal_collections_total{source,result}` counts the requests by result:
`success`, `not_modified` (304: nothing to store, counts as fresh), `not_found` (404 on a source with `notFoundIsEmpty`: no fact, not a failure), `fetch_error`, `rate_limited` (429: quarantined until Retry-After, not an alert), `invalid_payload` (the source changed its format: logged,
nothing stored), `restatement_gap` (a split reread lacks a stored session: nothing stored, price frozen), `store_error`. Every request sends the User-Agent
`automated news analysis <SIGNAL_CONTACT_EMAIL>` (rules for that address: [third-party-dpas.md](../compliance/third-party-dpas.md#signal-sources-adr-0036)): SEC EDGAR answers 403
without the e-mail; NWS and Wikimedia accept the repository URL sent when it
is unset. A value that
is no e-mail address disables the signal collection (error logged at start);
the Binance collection goes on.

**Point in time**: `observedAt` is never later than the collection, and never earlier than the value was public:
the source's own time when it gives a safe one (an EDGAR fact once its filing
day is over, US Eastern), otherwise the first collection that saw the value
(the ECB, NWS and Wikimedia give no release time; the store keeps that first
row; Twelve Data bars are dated 21:00 UTC of their session day). The NWS measurement time, earlier than its publication, is in
`details.measuredAt`. The period a value refers to is in the payload
(`period`). `confidenceScore` is the source's
`reliabilityScore` when collected. Both are served with every signal, never
filtered on.

**Storage**: table `signals`. `id` is the sha256 of source, subject, metric and
the observation key, so a replayed collection stores nothing twice (the first
value stays, unless the source is `restated`: the new value replaces it; after a split, or when no received session is stored, the whole history is read again, [ADR-0093](../adr/0093-split-rewrites-the-stored-price-history.md)). A sector signal is stored once, with `sector` set and
`asset_id` null.

**Query**: `GET /v2/signals/assets/:assetId?from=<date>&to=<date>[&dimension=][&metric=][&sourceId=]` (through the
gateway: `/v2/financial-scraper/signals/assets/:assetId`). `from` and `to` are
ISO dates or date-times, the window is `[from, to)`. The answer holds the asset,
then its own, its sector's and its areas' signals of its applicable dimensions in the
window, oldest first, at most 5000 (`truncated: true` beyond: ask again with `from` = the last `observedAt` and
`afterId` = its `id`); an asset the registry does not know answers 404.

**Attribution**: the answer carries `sourceId`, not the credit of the
`attribution` sources; `GET /v2/signals/sources` does. Its clients are internal
only: services admitted by the scraper ACL, and API key holders through the
gateway (the whole platform is internal).
Whatever shows or publishes their values outside gives the registry's
`accessPolicy.attribution` text.

**Consumers**: each consumer picks what it uses, over mTLS (`model-evaluator` and
`decision-consumer` for daily bars; the trainer one training window at a time, mapping
`BTCUSDT` → `BTC`): nothing changes here (ADR-0036, decision 14).
