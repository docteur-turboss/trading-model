# Environment Variables

Service abbreviation legend:

| Abbr. | Service                                                                                             |
| ----- | --------------------------------------------------------------------------------------------------- |
| All   | All services (financial-scraper, trader-trainer, etc.)           |
| FS    | financial-scraper                                                                                   |
| TT    | trader-trainer                                                                                      |
| GW    | api-gateway                                                                                         |
| AL    | audit-logger                                                                                        |
| ME    | model-evaluator                                                                                     |
| RX    | risk-execution                                                                                      |
| DCN   | decision-consumer                                                                                   |
| AI    | admin-interface                                                                                     |
| DC    | docker-compose.yml (host-side `.env` file)                                                          |

## Common — all services

Schema: `BaseEnvSchema` in `@trading-model/runtime-http` (`config/env`).

| Variable        | Type                                           | Default                 | Required | Description                   | Services |
| --------------- | ---------------------------------------------- | ----------------------- | -------- | ----------------------------- | -------- |
| `NODE_ENV`      | `development \| test \| staging \| production` | `development`           | no       | Runtime environment (compose and Helm set `production`) | All*     |
| `PORT`          | number                                         | `3000`                  | no       | Internal container HTTPS port | All*     |
| `TLS_KEY_PATH`  | string                                         | — | **yes**  | Path to TLS private key (PEM) | All*     |
| `TLS_CERT_PATH` | string                                         | — | **yes**  | Path to TLS certificate (PEM) | All*     |
| `TLS_CA_PATH`   | string                                         | —  | **yes**  | Path to CA certificate (PEM)  | All*     |
| `LOG_LEVEL`     | `error \| warn \| info \| debug` (case-insensitive) | unset: from `NODE_ENV` (`development` → `debug`, `staging` → `info`, otherwise `warn`) | no       | Level of the global logger, over `NODE_ENV`; compose and K8s set `info`. Invalid value: `NODE_ENV` default plus a WARN | All*     |
| `BUILD_VERSION` | string | `dev` | no | Release version, set at image build; label of `build_info` (its `service` label is `SERVICE_NAME`, equal to `job`) | All |
| `GIT_SHA` | string | `unknown` | no | Commit of the image, set at image build; label of `build_info` | All |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | URL                              | —                       | no       | OTLP/HTTP collector base URL; traces go to `<url>/v1/traces`. Unset: tracing off | All      |

## Service identity

Schema: `BusEnvSchema` in `@trading-model/messaging-client/create-bus-client`. FS and AL validate `SERVICE_NAME` and `INSTANCE_ID` in their own `env.ts`.

| Variable                          | Type   | Default                         | Required | Description                                      | Services       |
| --------------------------------- | ------ | ------------------------------- | -------- | ------------------------------------------------ | -------------- |
| `SERVICE_NAME`                    | string | _varies_                        | **yes** (GW: no, falls back to `unknown`)  | Service identity (`build_info` label)  | FS, TT, AL, GW, ME, RX, DCN |
| `INSTANCE_ID`                     | string | _varies_                        | **yes**  | Unique instance identifier                       | FS, TT, AL, ME, RX, DCN |

## Redis — shared connection

Schema: `RedisEnvSchema` in `@trading-model/persistence/redis-env`.

| Variable                     | Type   | Default    | Required | Description                                                               | Services                |
| ---------------------------- | ------ | ---------- | -------- | ------------------------------------------------------------------------- | ----------------------- |
| `REDIS_URL`                  | string | —          | no       | Redis URL (K8s `redis://redis-headless:6380`); the bus refuses to start without it | AL, TT, ME, RX, DCN |
| `REDIS_USERNAME`             | string | —          | no       | ACL user of the service (K8s: one per service, ADR-0047) | AL, TT, ME, RX, DCN |
| `REDIS_PASSWORD`             | string | —          | no       | Password of that user. K8s: key `REDIS_<SERVICE>_PASSWORD` of `trading-model-secrets` | AL, TT, ME, RX, DCN |
| `REDIS_TLS_MODE` | `optional \| required` | `optional` | no | `required`: TLS to Redis, needs `REDIS_TLS_CA` (ADR-0047, `docs/deployment/REDIS_TLS.md`) | AL, TT, ME, RX, DCN |
| `REDIS_TLS_CA` | path | — | with `required` | PEM CA of the Redis server certificates (K8s: `ca.crt` of Secret `redis-tls`) | AL, TT, ME, RX, DCN |
| `REDIS_TLS_SERVERNAME` | string | `redis` | no | Name the Redis certificate must carry | AL, TT, ME, RX, DCN |

## API Gateway

| Variable              | Type   | Default                          | Required | Description                     | Services |
| --------------------- | ------ | -------------------------------- | -------- | ------------------------------- | -------- |
| `RATE_LIMIT_WINDOW_MS` | number | `60000`                         | no       | Rate limit window (ms)          | GW       |
| `RATE_LIMIT_MAX`      | number | `100`                            | no       | Max requests per window, per pod: effective limit per client = value x replicas (HPA 2-8), i.e. 200 to 800 per 60 s by default (ADR-0047) | GW       |
| `AUTH_TOKENS`         | string | —                                | **yes**  | Comma-separated API keys `name:scope1+scope2[:AAAA-MM-JJ]:secret` (optional UTC expiry day, key refused with 401 after it; malformed date refused at startup) (name `op-[0-9]{2,4}` or `svc-[a-z0-9-]{1,32}`, any other name refused at startup) (in production each secret: at least 32 characters, no `change-me`; start refused otherwise) (scopes `read`, `audit:read` (audit routes), `risk:admin` (engage), `risk:rearm` (re-arm); secret without `:`). A bare secret (old format) is refused at startup (ADR-0059) | GW |
| `PROXY_TIMEOUT_MS`    | number | `10000`                          | no       | Proxy total deadline (ms)       | GW       |
| `PROXY_MAX_CONCURRENT` | number | `16` | no | Proxied requests in flight at once; past it 503 + `Retry-After: 1` (buffered answers up to `PROXY_MAX_RESPONSE_BYTES` each) | GW |
| `PROXY_MAX_RESPONSE_BYTES` | number | `5242880` (5 MiB) | no       | Largest upstream answer the gateway buffers; past it the upstream request is cut and the client gets 502 `Upstream response too large` (ADR-0054) | GW |

## Trader Trainer

| Variable                          | Type         | Default           | Required | Description                          | Services |
| --------------------------------- | ------------ | ----------------- | -------- | ------------------------------------ | -------- |
| `TRAINER_SYMBOLS`                 | string       | `BTCUSDT,ETHUSDT` | no       | Comma-separated trading symbols      | TT       |
| `TRAINER_ASSETS`                | string       | empty             | no       | `ASSET:type` pairs (`AAPL:equity,AGG:bond`): registry assets trained on daily bars rebuilt from their `market` signals, the asset id being the model symbol (ADR-0083); empty: crypto only | TT       |
| `TRAINER_ASSET_COSTS`           | JSON         | `{}`              | no       | `{"equity":{"feeRate":0.0005,"executionCostRate":0.0005}}`: costs of the daily assets by type over the defaults of ADR-0083 | TT       |
| `TRAINER_SYMBOL_ASSETS`           | string       | empty             | no       | `SYMBOL:ASSET` pairs (`BTCUSDT:BTC,ETHUSDT:ETH`): registry asset whose point-in-time signal window (30 days) a session reads and measures; empty: no call | TT       |
| `TRAINER_SIGNAL_FEATURES`         | string       | empty             | no       | `SUBJECT:dimension:metric` list (`BTC:social:pageviews`, subject = asset, sector or area): signals fed to the network as value, age and confidence inputs, 3 per metric (ADR-0081); read only with `FEATURE_SIGNAL_INPUTS`; each key must match the format or the service refuses to start; a key that finds no signal in the window logs a warning and trains on zeros; a symbol absent from `TRAINER_SYMBOL_ASSETS` reads no signal at all: zeros, no warning | TT       |
| `FEATURE_SIGNAL_INPUTS`           | boolean      | `false`           | no       | Feature flag (ADR-0039): `true` appends the `TRAINER_SIGNAL_FEATURES` inputs to the 18 market inputs; `false`: input and published genome as before | TT       |
| `FEATURE_MARKET_INPUT_GROUPS` | boolean | `false` | no | Feature flag (ADR-0039, ADR-0099): `true` adds the 5m / 15m / 1h candle, order book and trade input groups, each a group of the input mask; a model trained with them is served by `decision-consumer`, which then reads at least 1500 one-minute bars whatever `DECISION_WINDOW_BARS` | TT |
| `FEATURE_INPUT_MASK_GENE`         | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0082): `true` lets the GA evolve a mask over the input groups (candle, window, one per signal metric); `false`: no mask, genome and manifest as before | TT       |
| `FEATURE_SHARED_TRUNK`            | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0076 step 1): `true` trains all the symbols in one session, hidden layers shared, one output head per symbol, each symbol published as its own model with `components` naming the trunk; `false`: one session per symbol, genome and manifest as before; startup refuses a group mixing `TRAINER_ASSETS` (daily) and `TRAINER_SYMBOLS` (intraday) | TT       |
| `FEATURE_SECTOR_MANAGER`          | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0076 step 4): `true` also trains, after each symbol session, a GA + DQN population of class-predicting analysts and publishes the best as `analyst.<symbol>` (`role: analyst`), then the manager of the symbol's registry sector as `sector.<assetType>.<sector>` (`role: sector`); `false`: sessions unchanged. Turn it on only once every manifest reader (model-evaluator) runs a release that knows `role: analyst` and `role: sector`: N-1 readers refuse it (closed list). Not applied to the symbols grouped by `FEATURE_SHARED_TRUNK` (no analyst for them); the analyst and manager sessions each add a `TRAINER_TIME_BUDGET_MS`. An intraday symbol has a sector only if `TRAINER_SYMBOL_ASSETS` maps it to a registry asset (which also makes its session read that asset's signals); otherwise a warning is logged and no manager trains | TT       |
| `FEATURE_ANALYST_SIGNAL_VECTOR` | boolean | `false` | no | Feature flag (ADR-0039, #4185): with `FEATURE_SECTOR_MANAGER`, `true` makes each analyst emit a signal vector (score, confidence, volatility, liquidity, horizon) instead of a class distribution; `false`: unchanged. A reader of an earlier release cannot replay a manager over vector analysts (input size mismatch): turn it on only once every reader is upgraded | TT |
| `FEATURE_ALLOCATOR` | boolean | `false` | no | Feature flag (ADR-0039, ADR-0076 step 5): with `FEATURE_SECTOR_MANAGER`, `true` also trains, after each new sector manager once two sectors have one, a GA population of allocators over the newest manager of each sector (frozen with its analysts) and publishes the best as `allocator.default` (`role: allocator`, `components` = those manager versions), trained and published under `maxDrawdown` 0.04 and `maxVar` 0.01 (update model-evaluator first: an older one records `replay-error` on it); `false`: nothing else changes. Adds a `TRAINER_TIME_BUDGET_MS` per manager session | TT |
| `FEATURE_ALLOCATOR_EVENTS` | boolean | `false` | no | Feature flag (ADR-0039, ADR-0076 §5). Trainer, with `FEATURE_ALLOCATOR`: the allocator also learns `priceMove`, `volumeMultiple` and `topK`; on a bar only the `topK` assets with the strongest events (relative excess over the threshold, tie: symbol order) are moved, the others keep their position. Manifest `genome.rl.horizon.decision.topK` (optional; update model-evaluator first) | TT |
| `FEATURE_ALLOCATOR_LEVERAGE` | boolean | `false` | no | Feature flag (ADR-0039, ADR-0076 §8). Trainer, with `FEATURE_ALLOCATOR`: the allocator also learns an exposure multiplier up to 1.5 and a short on the first replayed asset up to 0.25 (update model-evaluator first). `risk-execution`: `true` lets `RISK_LIMITS_JSON` set `maxLeverage` (ceiling 2), `maxHedgeFraction` (ceiling 0.5) and `hedgeSymbol`; `false`: spot only. These ceilings are accepted but exposure stays bounded by `instrumentExposurePct` / `globalExposurePct` (at most 0.1 of the allocated capital): a short never exceeds 10 %, and the model may learn exposures `risk-execution` refuses | TT, RX |
| `TRAINER_INPUT_MASK_PROTECT_CANDLE` | boolean    | `false`           | no       | `true` keeps the candle group active in every mask the GA evolves (ADR-0082); read only with `FEATURE_INPUT_MASK_GENE` | TT       |
| `TRAINER_DATA_WINDOW`             | number       | `145000`          | no       | Candles kept per symbol (1m bars: about 100 days); with `TRAINER_TEST_SPLIT` it must leave 43 230 test bars for an admission verdict (ADR-0069) | TT       |
| `TRAINER_VALIDATION_SPLIT`        | number (]0, 1[) | `0.15`            | no       | Fraction of the steps left after the test cut, used for validation (selection) | TT       |
| `TRAINER_TEST_SPLIT`              | number (]0, 1[) | `0.3`             | no       | Newest fraction of the steps never used by training nor selection; published metrics come from it (ADR-0068) | TT       |
| `TRAINER_GENERATIONS`             | number       | `50`              | no       | Number of GA generations             | TT       |
| `TRAINER_POPULATION_SIZE`         | number       | `20`              | no       | GA population size                   | TT       |
| `TRAINER_TIME_BUDGET_MS`          | number       | `900000` (15min)  | no       | Max training time per run            | TT       |
| `TRAINER_INTERVAL_MS`             | number       | `14400000` (4h)   | no       | Time between two training sessions   | TT       |
| `TRAINER_MAX_DATA_AGE_MS`         | number       | `900000` (15min)  | no       | Newest candle older than this: symbol not trained | TT       |
| `TRAINER_EPISODES_PER_INDIVIDUAL` | number       | `10`              | no       | DRL episodes per genome evaluation (any integer ≥ 1 is accepted; below 10 the risk ratios and drawdown rest on too few episodes; adaptive control keeps 10–30) | TT       |
| `TRAINER_FITNESS_TYPE`            | enum         | `total_pnl`       | no       | GA scalar fitness: `total_pnl`, `sharpe`, `sortino`, `calmar`, `composite` (ADR-0025) | TT       |
| `FEATURE_RISK_ADJUSTED_FITNESS`   | boolean      | `true`            | no       | Feature flag (ADR-0039): `false` forces fitness `total_pnl` whatever `TRAINER_FITNESS_TYPE` says. Invalid value: refused at startup | TT       |
| `FEATURE_ACTION_SPACE_GENE`        | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0076): `true` lets the GA mutate the action set (partial order sizes, recorded as `actions` in the manifest); `false`: `sell_hold_buy`, never mutated | TT       |
| `FEATURE_TOPOLOGY_GENES`           | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0076 step 3): `true` bounds the depth (1 to 4 hidden layers) and layer width (8 to 128 neurons) the GA evolves per symbol; `false`: unbounded as before | TT       |
| `FEATURE_SHARED_ENCODERS`          | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0076 step 2, first part): `true` adds to each genome one encoder gene per active input group (vector size in {16, 32, 64, 128}, depth and width within the topology bounds), crossed by group, following the mask of `FEATURE_INPUT_MASK_GENE` (a cut group has none); without a mask the whole input is one group, `0`; the network is then the encoders (shared by all symbols, trained by every symbol's transitions) and a head per asset, each asset model carrying the encoder weights until the encoder models exist; with the flag, one replay buffer per genome for all symbols, each transition training the head of its symbol; `false`: genome unchanged | TT       |
| `FEATURE_EVENT_DRIVEN_DECISIONS`   | boolean      | `false`           | no       | Feature flag (ADR-0039, ADR-0076 §5): `true` makes the agent decide on market events (price move, volume) instead of every bar; network gets a 33rd input `BarsSinceDecision`. `false`: genome and manifest unchanged. Invalid value: refused at startup | TT       |
| `FEATURE_ANCHORED_EVENT_DECISIONS` | boolean | `false` | no | Feature flag (ADR-0039, ADR-0076 §5): with the flag above, `true` gives new genomes `anchorBars` (60): training, replay and `decision-consumer` decide on the same event bars. `DECISION_WINDOW_BARS` must then be at least 180 | TT |
| `FEATURE_EXTRA_EVENT_DETECTORS` | boolean | `false` | no | Feature flag (ADR-0039, ADR-0076 §5, #4183): with `FEATURE_EVENT_DRIVEN_DECISIONS`, `true` gives each genome four more decision genes (`bookImbalance`, `tradeMultiple`, `maFast`, `maSlow`, fixed bounds) and three detectors: top-10 book imbalance, largest trade size over its own 24 h mean (the `order-book` and `trades` inputs, so the flag takes effect only with `FEATURE_MARKET_INPUT_GROUPS`, else no extra gene; a masked-off group silences its detector) and a moving average cross; `false`: genome, manifest and decision bars as before. Replay in model-evaluator needs a release that reads them | TT |
| `TRAINER_SHARED_TRUNK_SYMBOLS_PER_GENERATION` | int | `0` | no | ADR-0076 step 1, read only with `FEATURE_SHARED_TRUNK`: symbols each generation trains and evaluates on, a rotating subset of the group (k in [1, number of symbols], refused above; `0`: `max(1, floor(N / 3))`; k = N: every symbol every generation) | TT       |
| `TRAINER_SEED_OFFSET`             | int          | `0`               | no       | Added to the default PRNG seeds: same value and same data give the same run apart from the time budget: a stop on `TRAINER_TIME_BUDGET_MS` uses `Date.now()`, so runs are not reproducible to the generation (A/B measures, ADR-0030) | TT       |
| `TRAINER_OBSERVE_POSITION`        | boolean      | `true`            | no       | Show the agent its position (`false`: a constant input, to measure what it is worth, ADR-0025) | TT       |
| `TRAINER_WALK_FORWARD_FOLDS`      | number (1-2) | `1`               | no       | Walk-forward folds per training run (ADR-0030); `1`: a single train/validation split | TT       |
| `TRAINER_MODEL_DIR`               | string       | `/data/checkpoints/models` | no | Model artifact directory (ADR-0022), on the checkpoint volume shared by the replicas; model-evaluator, decision-consumer and risk-execution mount it read-only (ADR-0089) | TT, ME, RX, DCN |
| `TRAINER_MODEL_RETENTION`         | number (≥1)  | `20`              | no       | Model versions kept per symbol           | TT       |

## Model Evaluator

| Variable | Type | Default | Required | Description | Services |
| --- | --- | --- | --- | --- | --- |

## Risk/Execution

ADR-0064. Limits are validated at startup and refuse to start above their hard ceiling in code (`services/risk-execution/src/domain/limits.ts`); percentages are shares of `RISK_ALLOCATED_CAPITAL`.

| Variable | Type | Default | Required | Description | Services |
| --- | --- | --- | --- | --- | --- |
| `EXECUTION_MODE` | `paper \| live` | `paper` | no | The service refuses `live` outside production, without live keys, and `paper` with live keys. No live adapter exists yet: `live` stops the start | RX |
| `DEPLOYMENT_ENV` | `development \| ci \| staging \| production` | `development` | no | The deployment (NODE_ENV is `production` everywhere in K8s); no chart values set `production` until ADR-0098 is decided | RX |
| `BROKER_API_KEY` | string | _(unset)_ | no | Live broker key, in the production Secret only; its presence in paper mode refuses the start | RX |
| `BROKER_API_SECRET` | string | _(unset)_ | no | Live broker secret, same rule as `BROKER_API_KEY` | RX |
| `RISK_STATE_DIR` | string | `/data/risk-execution` | no | Durable state (kill switch, orders, paper ledger); a ReadWriteOncePod PVC in K8s; a `.lock` lease (`host:pid:starttime`) refuses a second live writer, also from another pod. An unreadable state engages the global kill switch | RX |
| `RISK_ALLOCATED_CAPITAL` | number | `10000` | no | Allocated capital of the mode (policy §2) | RX, DCN (same value, checked by `config:check`: decision-consumer sizes orders on it) |
| `RISK_INSTRUMENTS` | JSON | `{"BTCUSDT":{"maxQuantity":0.01}}` | no | Allow-list of spot instruments with their quantity cap per order | RX, DCN (same value, checked by `config:check`: decision-consumer splits a gap under the cap) |
| `RISK_LIMITS_JSON` | JSON | `{}` | no | Overrides of the other caps of ADR-0064 §2 (at or below their ceiling) | RX, DCN (same value, checked by `config:check`: `orderNotionalPct` and `priceBandPct` size the slices) |
| `RISK_OWNER_ACTOR` | string | `op-02` | no | Only this actor (a gateway key name: `op-NNNN` or `svc-` name) re-arms after the drawdown stop (policy §4.4) | RX |
| `RISK_TICK_MS` | number | `10000` | no | Period of expiry, stale-data, limit and reconciliation checks | RX |

## Decision Consumer

ADR-0087. Paper only: no broker key, no kill switch, no mode choice (ADR-0064 §1, §5, §6).

| Variable | Type | Default | Required | Description | Services |
| --- | --- | --- | --- | --- | --- |
| `PROMOTED_MODELS` | string | _(empty)_ | no | Models promoted by hand, `symbol@version` separated by commas, one version per symbol (ADR-0087 §2). Empty: nothing decides. A promoted model that is not `admissible` (ADR-0069) decides nothing; the trainer never prunes it | DCN, TT |
| `DECISION_TICK_MS` | number | `10000` | no | Period of the pass over the promoted models; each decides once per closed bar of its manifest interval (1 min or 1 day) | DCN |
| `DECISION_WINDOW_BARS` | number | `500` | no | Bars of the window a decision is computed on (at least 50, also the contiguous bars a decision needs: daily stock series need about 75 or more): features normalise from its first bar | DCN |
| `FEATURE_HIERARCHY_DECISIONS` | boolean | `false` | no | Feature flag (ADR-0039): `true` lets the promoted `allocator.default` decide its assets from the hierarchy target weights every bar (ADR-0076 §8), orders to risk-execution under model `allocator.default`; needs `REDIS_URL` for the drawdown high-water mark; the assets it covers are no longer decided by their own model | DCN |
| `FEATURE_TRAINED_DECISION_BARS` | boolean | `false` | no | Feature flag (ADR-0039): `true` sends intents only on the bars the model decides on in training (`frameSkip`, or detectors and `minGap` in `on_event`); `false`: the position is re-synced on every bar | DCN |

## Financial Scraper — Market data

| Variable                   | Type    | Default                   | Required | Description                                                                 | Services |
| -------------------------- | ------- | ------------------------- | -------- | --------------------------------------------------------------------------- | -------- |
| `BINANCE_BASE_URL`         | URL     | `https://api.binance.com` | no       | Binance public REST API base URL (no account or API key, ADR-0026)          | FS       |
| `SYMBOLS_TO_TRACK`         | string  | empty                     | no       | Symbols to scrape, CSV (`BTCUSDT,ETHUSDT`). Empty: no market data collected | FS       |
| `SCRAPE_INTERVAL`          | string  | `*/1 * * * *`             | no       | Cron expression of the scrape                                               | FS       |
| `SIGNAL_COLLECTION_ENABLED` | boolean (`true`/`1`) | `true` | no | Collects the signal registry sources (ADR-0036) where the scrape cron runs; `false` in CI, which must not call the real sources | FS |
| `SIGNAL_REGISTRY_FILE` | string (path) | unset | no | Signal registry read at startup instead of the copy bundled in the image (issue #1308), checked by the same `parseSignalRegistry`: a broken file stops the pod. K8s: ConfigMap `financial-scraper-signal-registry` at `/etc/signal-registry`; compose: bind mount. Read once: a change rolls the pods, no hot reload | FS |
| `SIGNAL_CONTACT_EMAIL` | string (e-mail) | empty | no | Contact e-mail in the User-Agent of the signal sources (SEC EDGAR answers 403 without one); must be a functional, non-nominative address (project alias, no personal data sent to the US sources, see data-processing-register.md); never committed: `.env` for compose, GitHub environment secret for K8s. A value that is no e-mail disables the signal collection only | FS |
| `GITHUB_READ_TOKEN` | string | empty | no | Read-only GitHub token (issues and pull requests of the repository) for the owner's task list; empty: `GET /api/tasks` answers `configured: false`; never logged or sent to the page; `.env` for compose (not yet wired in Helm) | AI |
| `CF_ACCESS_ISSUER` | string (URL) | empty | no | Cloudflare Access team domain (`https://<team>.cloudflareaccess.com`): token issuer and source of the signing keys (`/cdn-cgi/access/certs`). Any of the three `CF_ACCESS_*` empty: the service starts and answers 403 to everyone but probes and `/metrics` (ADR-0100) | AI |
| `CF_ACCESS_AUDIENCE` | string | empty | no | Audience (AUD tag) of the Cloudflare Access application the token must carry | AI |
| `CF_ACCESS_EMAIL` | string (e-mail) | empty | no | The only address accepted; secret, never committed, never logged | AI |
| `GITHUB_REPOSITORY` | string | `docteur-turboss/trading-model` | no | `owner/name` read for the task list | AI |
| `ALERTMANAGER_URL` | string (URL) | `http://alertmanager:9093` | no | Alertmanager read (GET only, never a silence) by `GET /api/alerts`; unreachable: 502, never an empty list | AI |
| `LOKI_URL` | string (URL) | `http://loki:3100` | no | Loki read (GET only) by `GET /api/alerts/:fingerprint/logs`: 50 lines max, ±5 min around the alert start, sensitive keys masked; unreachable: 502 | AI |
| `TASKS_CACHE_SECONDS` | number | `180` | no | Cache of the GitHub task list; GitHub down: last list kept | AI |
| `SIGNAL_NON_COMMERCIAL_ACCEPTED` | string (comma-separated ids) | empty | no | Ids of `non-commercial` signal sources (ADR-0075) the operator accepts to collect. In production, financial-scraper refuses to start while such a source is active (its `SIGNAL_KEY_*` set) and not listed; elsewhere only a `warn` | FS |
| `SIGNAL_KEY_<SOURCE>` | string (API key) | unset | no | Free API key of one signal source (`accessPolicy.auth.env` of its registry entry, prefix `SIGNAL_KEY_` required, one variable per source), sent in the header or query parameter the entry declares; never in the registry, a log or an error. Unset: the source alone is not scheduled, a warning is logged and `fs_signal_source_disabled{source,reason="missing_key"}` is 1. With a new source, add it as an optional `secretKeyRef` of the collector and in `.env.example` / `docker-compose.yml`; used by `fred-us-macro` (`SIGNAL_KEY_FRED`) `eia-weekly-energy` (`SIGNAL_KEY_EIA`, free registration at eia.gov/opendata/register.php) `twelvedata-daily-prices` (`SIGNAL_KEY_TWELVEDATA`, ADR-0080) and `courtlistener-dockets` (`SIGNAL_KEY_COURTLISTENER`, value `Token <key>`) | FS |

## Financial Scraper — Database

| Variable      | Type   | Default             | Required | Description                      | Services |
| ------------- | ------ | ------------------- | -------- | -------------------------------- | -------- |
| `DB_USER`     | string | `root`              | in production | MySQL user; production refuses `root` | FS       |
| `DB_PASSWORD` | string | `""`                | in production | MySQL password; production refuses an empty one | FS       |
| `DB_NAME`     | string | `financial_scraper` | no       | MySQL database name              | FS       |
| `DB_HOST`     | string | `127.0.0.1`         | no       | MySQL host (compose sets `mysql`) | FS       |
| `DB_PORT`     | number | `3306`              | no       | MySQL port                       | FS       |
| `DB_SSL_CA`   | path   | —                   | no       | PEM CA of the MySQL server certificate: TLS with certificate and host name check (K8s: `ca.crt` of Secret `mysql-client-<user>`, ADR-0060) | FS, migrate |
| `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` | bool | `false` | no | `true` lets mysql2 fetch the server RSA key over plain TCP (compose stack without TLS only) | FS, audit-logger, migrate, index-build |
| `DB_SSL_CERT` / `DB_SSL_KEY` | path | — | no | PEM client certificate and key of the MySQL user, both or none (K8s: Secret `mysql-client-<user>`, issued by cert-manager; MySQL maps it to the user with `REQUIRE ISSUER / SUBJECT`) | FS, migrate |

## Message bus (library, ADR-0073)

Redis connection above, required ([ADR-0073](../adr/0073-message-bus-as-a-redis-streams-library.md)).

## Audit Logger — MySQL

audit-logger reads the `DB_*` variables of [Financial Scraper — Database](#financial-scraper--database) (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL_CA`, `DB_SSL_CERT`, `DB_SSL_KEY`). K8s: MySQL user `audit-logger`, password from Secret key `MYSQL_AUDIT_PASSWORD` of `trading-model-secrets`, client certificate `mysql-client-audit-logger`. Compose: user `audit-logger` (password `MYSQL_AUDIT_PASSWORD`), created by the one-shot `audit-db-user`.

## MySQL retention job (ADR-0051)

Read by `scripts/retention-mysql.sh` (K8s CronJob `db-retention`; the compose deployment installs no scheduled purge). Not a service setting: set in `deploy/k8s/jobs/retention-cronjob.yaml` (K8s) or the shell that runs the script (compose).

| Variable                  | Type   | Default                | Required | Description | Services |
| ------------------------- | ------ | ---------------------- | -------- | ----------- | -------- |
| `RETENTION_DAYS`          | number (≥1) | `1827` (5 years)  | no       | Age after which rows are deleted; tables: [Retention job](BACKUP_DR.md#retention-job) | retention job |
| `RETENTION_SIGNALS_DAYS`  | number (≥1) | `RETENTION_DAYS`  | no       | Same for `signals` (column `observed_at`) | retention job |
| `RETENTION_ORDER_BOOKS_DAYS` | number (≥1) | `RETENTION_DAYS` | no       | Same for `market_order_books` (column `timestamp`); the K8s CronJob sets 180 (ADR-0053) | retention job |
| `RETENTION_BATCH_SIZE`    | number (≥1) | `10000`           | no       | Rows per `DELETE ... LIMIT`; at most 1000 for `market_order_books` (~5 KB a row) | retention job |
| `RETENTION_PAUSE_SECONDS` | number (≥0) | `1`               | no       | Pause between two batches | retention job |
| `MYSQL_RETENTION_PASSWORD` | string | —                      | **yes** in K8s | Password of MySQL user `retention` (SELECT, DELETE on the [purged tables](BACKUP_DR.md#retention-job)). Key of Secret `trading-model-secrets`, read by `db-migrate-user` and `db-retention` | retention job |

## Database exporters (ADR-0056)

Passwords of the read-only users of the exporter sidecars (`docs/architecture/databases.md`, "Monitoring users"). K8s: keys of Secret `trading-model-secrets`, checked by `deploy.yml`. Compose: `.env`.

| Variable                  | Type   | Default | Required | Description | Services |
| ------------------------- | ------ | ------- | -------- | ----------- | -------- |
| `MYSQL_EXPORTER_PASSWORD` | string (`[A-Za-z0-9_.@%+=-]`) | — | **yes** (K8s and compose) | Password of MySQL user `exporter`, created by `db-migrate-user` (K8s) or `mysql-exporter-user` (compose), read by the `mysqld-exporter` sidecars | mysqld-exporter |
| `REDIS_EXPORTER_PASSWORD` | string | — | **yes** in K8s | Password of the Redis ACL user `exporter` (`redis.sh`), read by the `redis-exporter` sidecar | redis-exporter |

## Audit Logger — Audit chain (ADR-0027)

| Variable                  | Type    | Default          | Required | Description | Services |
| ------------------------- | ------- | ---------------- | -------- | ----------- | -------- |
| `AUDIT_RETENTION_DAYS`    | number  | `1827` (5 years) | no       | Retention of the audit events; also the minimum Object Lock retention of the anchors | AL |
| `AUDIT_CHAIN_INTERVAL_MS` | number  | `900000` (15min) | no       | Interval of the chain verification and anchoring cycle | AL |
| `AUDIT_ANCHOR_BUCKET`     | string  | —                | **yes** in production | S3 bucket with Object Lock holding the chain anchors. Unset: the chain is verified but not anchored (startup warning); in production `AUDIT_ANCHOR_REQUIRED=true` makes the service refuse to start without it (K8s: Secret `audit-anchor-s3`, checked by `deploy.yml`) | AL |
| `AUDIT_ANCHOR_PREFIX`     | string  | `audit-chain-mysql/` | no     | Object key prefix of the anchors (`audit-chain/` holds those of the chain closed in 2026-12) | AL |
| `AUDIT_ANCHOR_REGION`     | string  | `us-east-1`      | no       | S3 region of the anchor bucket | AL |
| `AUDIT_ANCHOR_ENDPOINT`   | URL     | —                | no       | S3-compatible endpoint (MinIO, Scaleway...), path-style requests. Unset: AWS | AL |
| `AUDIT_ANCHOR_REQUIRED`   | boolean (`true`/`1`) | `false` | no (`true` in production) | Refuse to start without `AUDIT_ANCHOR_BUCKET`. Set `true` by the production target, recreated once ADR-0098 is decided | AL |

## Docker Compose (`.env` file on host)

`MYSQL_EXPORTER_PASSWORD` ([Database exporters](#database-exporters-adr-0056)) are required too. Template: `.env.example`; never commit `.env`. `.env` holds secrets and machine settings only. Behaviour options (`TRAINER_*`, `FEATURE_*`, `SYMBOLS_TO_TRACK`, `SCRAPE_INTERVAL`, `SIGNAL_NON_COMMERCIAL_ACCEPTED`) live in the versioned `deploy/compose/services.env` (`env_file` of financial-scraper, trader-trainer, decision-consumer, risk-execution); each line is `X=${X:-value}`, so a shell variable or a `.env` line overrides it for a local trial.

| Variable              | Type   | Default                 | Description                        | Services |
| --------------------- | ------ | ----------------------- | ---------------------------------- | -------- |
| `SCRAPER_PORT`        | number | `8445`                  | Host port for financial-scraper    | DC       |
| `TRAINER_PORT`        | number | `8446`                  | Host port for trader-trainer       | DC       |
| `GATEWAY_PORT`        | number | `8448`                  | Host port for api-gateway          | DC       |
| `AUDIT_PORT`          | number | `8450`                  | Host port for audit-logger         | DC       |
| `EDGE_PORT`           | number | `8449`                  | Host port for edge-proxy (HTTP)    | DC       |
| `EDGE_LIMIT_KEY_INC`  | path   | `./deploy/helm/trading-model/files/edge-proxy/edge-limit-key.inc` | Edge rate-limit key file; `edge-limit-key.off.inc` disables the limit for k6 load runs | DC |
| `MYSQL_ROOT_PASSWORD` | string | (required)              | MySQL root password                | DC       |
| `MYSQL_USER`          | string | `scraper`               | MySQL application user (rights on the financial-scraper tables only) | DC |
| `MYSQL_PASSWORD`      | string | (required)              | Password of `MYSQL_USER`           | DC       |
| `MYSQL_AUDIT_PASSWORD` | string | (required)             | Password of the MySQL user `audit-logger` (SELECT/INSERT on the audit tables only) | DC |
| `GRAFANA_PASSWORD`    | string | (required)              | Grafana admin password             | DC       |
| `GRAFANA_OIDC_ENABLED` | string | `false` (compose), unset (K8s) | `true` turns on Grafana OIDC login and hides the local login form (`GF_AUTH_DISABLE_LOGIN_FORM`, K8s); off otherwise (ADR-0063) | DC, K8s |
| `GRAFANA_ALLOWED_CIDRS` | string | unset | GitHub environment variable (K8s): comma-separated CIDRs, set by `release.sh render` as `whitelist-source-range` of `grafana-ingress`; unset, the overlay's allow-list applies (base: private and loopback ranges; `staging`: placeholder that lets nobody in) (issue #1630) | K8s |
| `GRAFANA_BASIC_AUTH_ENABLED` | string | unset (K8s) | Set `false` together with `GRAFANA_OIDC_ENABLED=true`: refuses `Authorization: Basic` on the public Ingress (`GF_AUTH_BASIC_ENABLED`); unset keeps Grafana's default (on). Break-glass: `runbook-grafana-break-glass.md` | K8s |
| `GRAFANA_OIDC_CLIENT_ID` | string | (unset) | OIDC client id (ADR-0063) | DC, K8s |
| `GRAFANA_OIDC_CLIENT_SECRET` | string | (unset) | OIDC client secret (K8s: key of `trading-model-secrets`) (ADR-0063) | DC, K8s |
| `GRAFANA_OIDC_AUTH_URL` | string | (unset) | OIDC authorization endpoint (ADR-0063) | DC, K8s |
| `GRAFANA_OIDC_TOKEN_URL` | string | (unset) | OIDC token endpoint (ADR-0063) | DC, K8s |
| `GRAFANA_OIDC_API_URL` | string | (unset) | OIDC userinfo endpoint (ADR-0063) | DC, K8s |
| `GRAFANA_OIDC_ALLOWED_DOMAINS` | string | (unset) | E-mail domains allowed to log in; required with OIDC on: `deploy.yml` refuses the deploy without it (ADR-0063) | DC, K8s |
| `GRAFANA_ROOT_URL` | string | `http://localhost:3000/` (compose) | Public Grafana URL, base of the OIDC `redirect_uri`; K8s: `https://grafana.<host>/` of the ingress (ADR-0063) | DC, K8s |
| `MYSQL_DATABASE`      | string | `financial_scraper`     | MySQL database name                | DC       |
| `IMAGE_REGISTRY`      | string | `ghcr.io/docteur-turboss` | Container registry prefix          | DC       |
| `IMAGE_TAG`           | string | `latest`                | Image tag to pull                  | DC       |

## Deploy workflow (GitHub environment variables)

| Variable | Type | Default | Description |
| -------- | ---- | ------- | ----------- |
| `BACKUP_S3_SECONDARY_BUCKET` (+ `_REGION`, `_ENDPOINT`, `_PROVIDER`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`) | `s3://bucket/prefix` + store settings | unset | Second off-site backup bucket at another provider: when set, `upload_offsite` sends it every file sent to `BACKUP_S3_BUCKET` (same tiers, metric `component="offsite-secondary"`), and `deploy.yml` checks it like the first (`scripts/backup-bucket-check.sh`). GitHub environment variables / secrets of the same names; `deploy.yml` writes them to the Secret `trading-model-backup-s3`. Unset: production deploy fails (`scripts/backup-config-check.sh`), warning elsewhere |
| `BACKUP_S3_SECONDARY_CHECK` | `warn` | unset | `warn` turns the production error of `scripts/backup-config-check.sh` for a missing second off-site bucket into a warning (emergency deploy); remove it once `BACKUP_S3_SECONDARY_BUCKET` is set. GitHub environment variable |
| `BACKUP_S3_ALLOWED_REGIONS` | space-separated list | EU regions of AWS (`eu-*`), Scaleway (`fr-par nl-ams pl-waw`), OVH (`gra sbg rbx par`), Backblaze (`eu-central-003`) | Regions the off-site backup bucket may be in. `deploy.yml` runs `scripts/backup-bucket-check.sh`: a bucket elsewhere, or whose region cannot be read, is an error in production and a warning elsewhere (`BACKUP_S3_IMMUTABILITY_CHECK=warn` downgrades both). GDPR art. 44, `docs/compliance/third-party-dpas.md` |

## Validation

Zod schemas validate the variables at startup: a missing or invalid value stops the service with `Invalid environment configuration` and the variable name.
