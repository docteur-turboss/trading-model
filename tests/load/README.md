# Load Tests

[k6](https://k6.io) tests of the public API, through the **edge-proxy** (compose host port 8449): the only external entry (ADR-0018). Services accept only SPIFFE mTLS clients, so k6 never targets a service or gateway port. Every route is in `PUBLIC_ROUTES` (`services/api-gateway/src/shared/public-routes.ts`); every check requires `status == 200`.

| Variable   | Default                 | Meaning                                                      |
| ---------- | ----------------------- | ------------------------------------------------------------ |
| `BASE_URL` | `http://localhost:8449` | Edge-proxy URL                                               |
| `API_KEY`  | empty                   | A key of `GATEWAY_AUTH_TOKENS` (E2E overlay: `e2e-api-key-0123456789abcdef0123456789abcdef`) |

Without a valid `API_KEY` the gateway answers 401: the checks fail and k6 exits non-zero.

## Run

```bash
# Stack: docker compose -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml up -d --build --wait ...
k6 run -e API_KEY=e2e-api-key-0123456789abcdef0123456789abcdef tests/load/k6/smoke-test.js      # 30 s, 2 VUs (what CI runs)
k6 run -e API_KEY=e2e-api-key-0123456789abcdef0123456789abcdef tests/load/scenarios/candles.js  # 2 min ramp to 25 VUs
# Docker: docker run --rm -i --network host -v $PWD/tests/load:/load grafana/k6:1.4.0 run -e API_KEY=... /load/k6/smoke-test.js
```

Tear the stack down afterwards: `docker compose -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml down -v`.

## Rate limit (429)

The gateway limits each IP (`RATE_LIMIT_MAX` per minute, default 100). The E2E overlay sets 2 000: enough for the smoke only (2 VUs, ~240 req/min). Beyond that the gateway answers 429, the `status == 200` checks fail and the run measures the limiter, not the latency.

Rates below are estimated from the script configuration (VUs, `sleep`), written 2026-11-08. They are not measured: no run has recorded them.

| Script                              | Estimated rate (one IP, not measured)  | Needs `RATE_LIMIT_MAX` |
| ----------------------------------- | -------------------------------------- | ---------------------- |
| `k6/smoke-test.js`                  | ~240 req/min                           | 2 000 (overlay as is)  |
| `scenarios/*.js`                    | 25 VUs, `sleep(0.5)`: ~50 req/s = ~3 000 req/min | 5 000 |
| `k6/stress-test.js`                 | 100 VUs, no sleep: bounded by latency (no measured figure) | 1 000 000 (effectively off) |

For the scenarios and the stress test, raise the limit with an extra compose file (the overlay value is not changed, CI keeps 2 000):

```yaml
# rate-limit-load.yml
services:
  api-gateway:
    environment:
      RATE_LIMIT_MAX: '1000000'
```

```bash
docker compose -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml -f rate-limit-load.yml up -d --build --wait ...
```

### Edge-proxy limit (429 before the gateway)

The edge-proxy limits each client address to 20 r/s, burst 60 (`deploy/edge-proxy/default.conf`). Smoke and soak (<= 4 r/s) stay under it; `scenarios/*.js` (~50 r/s) and `k6/stress-test.js` do not and would get 429 from the edge. For those runs switch the edge limit off (the K8s ConfigMap is unchanged):

```bash
EDGE_LIMIT_KEY_INC=./deploy/edge-proxy/edge-limit-key.off.inc docker compose -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml -f rate-limit-load.yml up -d --build --wait ...
```

## Scripts

| Script                           | Route (all `GET`)                                | Thresholds |
| -------------------------------- | ------------------------------------------------ | ---------- |
| `scenarios/candles.js`           | `/v2/financial-scraper/candles/symbols/BTCUSDT`  | SLO        |
| `scenarios/training-status.js`   | `/v1/trader-trainer/training-status`             | SLO        |
| `scenarios/audit-events.js`      | `/v1/audit-logger/events`                        | SLO        |
| `k6/smoke-test.js`               | the three above                                  | SLO        |
| `k6/stress-test.js`              | the three above, up to 100 VUs                   | stress (see below; objective, not measured), not the SLO |
| `k6/soak-test.js`                | the three above, constant `SOAK_VUS`, `SOAK_DURATION` | SLO on the first and last 10 % (see Soak) |

**SLO thresholds** (`docs/operations/slo.md`, shared as `SLO_THRESHOLDS` in `lib/public-api.js`): `checks rate>0.99`, `http_req_duration p(95)<2000`, `http_req_failed rate<0.01`. A run that breaks them violates the SLO.

**Stress thresholds** (`k6/stress-test.js`, declared in its header comment): `checks rate>0.95`, `http_req_duration p(95)<5000` and `p(99)<10000`, `http_req_failed rate<0.05`. They are deliberately looser: the stress test finds the load at which the system breaks, not whether it meets the SLO. A stress run that passes them can still violate the SLO, so never report it as SLO evidence.

## Capacity campaign (operator procedure)

Run on a production-sized host. Nothing here is run by CI; no figure is committed until an operator measures it.

1. **Prepare the host.** Free disk (Docker Desktop shares C: with other projects: `df -h /c`, keep 20 GB free), no other compose stack on the fixed `trading-*` names (or use the isolation overlay, see "Second stack" below), `.env` filled from `.env.example`. Stack up with the E2E overlay plus the rate-limit override above (`RATE_LIMIT_MAX: '1000000'` for stress and scenarios; for the soak see below).
2. **Scenarios**: `k6 run -e API_KEY=e2e-api-key-0123456789abcdef0123456789abcdef --summary-export=out/<name>.json tests/load/scenarios/<file>.js` for each of the three.
3. **Stress**: `k6 run -e API_KEY=e2e-api-key-0123456789abcdef0123456789abcdef --summary-export=out/stress.json tests/load/k6/stress-test.js`. Never report it as SLO evidence.
4. **Soak** (4 to 8 h):
   ```bash
   bash tests/load/soak-monitor.sh out/soak.csv 5 &      # samples every 5 min
   k6 run -e API_KEY=e2e-api-key-0123456789abcdef0123456789abcdef -e SOAK_DURATION=4h --summary-export=out/soak.json tests/load/k6/soak-test.js
   kill %1
   ```
5. **GA benchmark**: `bun run --cwd services/trader-trainer bench > out/ga-bench.json` (Node via ts-node, with the Node version of `Dockerfile`; check `runtime` in the JSON; twice: generations and fitness must match; `BENCH_VALIDATION` sets the validation size).
6. **Record**: fill the table below (date, commit, host, figure), keep the raw files (`out/*`) outside the repository or attach them to the issue. Then tear down: `docker compose -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml down -v --rmi local`.

### Soak

`k6/soak-test.js`: constant load, `SOAK_VUS` (default 2). Each VU does at most 2 req/s (`sleep(0.5)` per request, latency only lowers it), so at most 240 req/min for 2 VUs. Measured on 2026-11-08 (2 VUs, 5 min): 3.82 req/s (about 229 req/min), 0 % failures, no 429 with `RATE_LIMIT_MAX=2000` (see Results). Set `RATE_LIMIT_MAX` above `120 × SOAK_VUS`. `SOAK_DURATION` is `90s`, `5m`, `4h` (default `4h`). The run is split in three tagged phases: `start` (first 10 %), `main`, `end` (last 10 %). Thresholds: `checks rate>0.99`, error rate < 1 % and p95 < 2 s on `start` and on `end`. Read the drift by comparing `http_req_duration{phase:start}` and `{phase:end}` p95 in the summary: the thresholds only fail on an SLO breach, not on a slow drift inside the limit.

#### Second stack (isolation overlay)

`tests/load/docker-compose.isolate.yml` removes every `container_name` and host port, publishes only the edge on `18449` and drops the fixed network names, so a stack can run next to `trading-*` ones (Compose with `!reset` support, v2.24+). It lists the services of `docker-compose.yml`: a new service needs an entry (`bun run compose-ports:check` fails otherwise).

```bash
P=soak
docker compose -p $P -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml -f tests/load/docker-compose.isolate.yml up -d --build --wait
bash tests/load/soak-monitor.sh out/soak.csv 1 $P- &
docker run --rm -v "$PWD/tests/load:/load" grafana/k6:1.4.0 run -e BASE_URL=http://host.docker.internal:18449 -e API_KEY=e2e-api-key-0123456789abcdef0123456789abcdef -e SOAK_DURATION=5m /load/k6/soak-test.js   # from the host: BASE_URL=http://localhost:18449
kill %1
docker compose -p $P -f docker-compose.yml -f tests/e2e/docker-compose.e2e.yml -f tests/load/docker-compose.isolate.yml down -v --rmi local
```

Set the env vars `ci.yml` sets for the stack (`MYSQL_ROOT_PASSWORD`, `MYSQL_EXPORTER_PASSWORD`, `GRAFANA_PASSWORD`). MySQL can exceed its 180 s `start_period` on first start and `up --wait` then fails: run the same `up` again once MySQL is healthy.

`soak-monitor.sh <out.csv> [minutes] [prefix]`: CSV `timestamp,kind,name,value` with the RSS of every `trading-*` container (`rss_bytes`), and the free disk of C: (`disk_free_gb`). A leak is an RSS column that keeps growing between samples.

### GA benchmark

`services/trader-trainer/bench/ga-generation.bench.ts` (`bench` script, Node via ts-node, outside Jest and `src`, never run in CI): `runInProcess` on fixed synthetic data (random walk, 2 windows) with fixed seeds. Env: `BENCH_GENERATIONS` (10), `BENCH_POPULATION` (20), `BENCH_EPISODES` (1), `BENCH_STEPS` (500 training bars per window), `BENCH_VALIDATION` (validation bars per window, `BENCH_STEPS / 4`), `BENCH_SEED` (0, added to the PRNG seeds). JSON on stdout:

| Field | Meaning |
| ----- | ------- |
| `config`, `env` | Parameters and runtime/platform |
| `generationsRun`, `bestFitness` | Deterministic for the same `config`: must be equal across runs |
| `totalMs`, `msPerGeneration`, `medianMsPerGeneration` | Wall time; machine dependent, same order of magnitude across runs (generation cost follows genome size, so it varies inside a run) |
| `heapUsedStartBytes`, `heapUsedPeakSampleBytes`, `heapUsedEndBytes`, `rssEndBytes` | Heap sampled at each generation start; the peak is a sample, not a true maximum |

### Results

Fill it from real runs only, never from estimates.

| Date | Commit | Host | Test | Result | Raw file |
| ---- | ------ | ---- | ---- | ------ | -------- |
| 2026-11-23 | `b38594886` | dev host (Windows, 16 CPU, Docker Desktop 20 GB, Docker data on an HDD), isolated stack, `RATE_LIMIT_MAX=1000000`, edge limit off | scenarios (3), default VUs | candles 23.8 req/s, p95 163 ms (max 1.63 s); audit-events 25.7 req/s, p95 8.5 ms; training-status 25.7 req/s, p95 7.6 ms; 0 % failures, checks 100 %, all thresholds pass | not committed |
| 2026-11-23 | `b38594886` | dev host (Windows, 16 CPU, Docker Desktop 20 GB, Docker data on an HDD), isolated stack, `RATE_LIMIT_MAX=1000000`, edge limit off | stress: max VUs under the stress thresholds | 100 VUs (the script maximum) under the thresholds: 31 407 requests, 86.9 req/s average, p95 8.7 ms, max 60 ms, 0 % failures; no saturation reached, so the ceiling is above this load (the gateway 30 s cache serves most reads) | not committed |
| 2026-11-08 | `6b4a625e` | dev host (Docker Desktop, Windows), isolated stack | soak 5 min, 2 VUs (short, not a capacity figure) | 3.82 req/s, 0 % failures, no 429 (`RATE_LIMIT_MAX=2000`); p95 12.1 ms start / 12.37 ms end; journal pending 0 | not committed |
| 2026-11-23 | `b38594886` | dev host (Windows, 16 CPU, Docker Desktop 20 GB, Docker data on an HDD), isolated stack, `RATE_LIMIT_MAX=1000000`, edge limit off | soak 4 h, 2 VUs | 56 598 requests, 3.93 req/s, 0 % failures; p95 16.5 ms start / 13.5 ms end (no drift); RSS: api-gateway 51 MiB to 84 MiB in the first 10 min then 84 to 91 MiB over 3 h 50, discovery-server 48 to 63 MiB (flat after 10 min), redis 6 to 9 MiB, trader-trainer oscillates 58 to 122 MiB (GC), no steady leak; journal max pending 0, oldest age 0 s | not committed |
| 2026-12-03 | `de8fc831f` | dev host (Windows, 16 CPU, node v26.13.1, shared with other sessions, CPU load 12 to 70 % between runs) | GA bench, `BENCH_VALIDATION=15217 BENCH_EPISODES=10 BENCH_STEPS=2000 BENCH_GENERATIONS=5` (production validation size: 145 000 candles, test split 0.3, validation split 0.15), population 20, twice | same `generationsRun` 5 and `bestFitness` -67.420 on both runs; median 32.3 / 35.5 s per generation (26.1 to 50.9 s), 176 / 189 s for 5 generations, heap peak sample 415 / 390 MiB. The bench evaluates 2 windows, a default production session 1 (1 fold, 1 symbol): same run with `[1]` instead of `[1, 2]` (local edit, twice) gives median 15.8 / 13.7 s per generation, 85 / 67 s for 5 generations. So the 300 s budget fits about 18 to 22 of the 50 generations on this host: the 2026-11-23 conclusion "no worker pool" (#2061), measured on 500 validation bars, does not hold at production size | not committed |
| 2026-11-23 | `b38594886` | dev host (Windows, 16 CPU, bun 1.4.4), after the soak | GA bench, defaults (10 generations, population 20, 1 episode, 500 steps), twice | same `generationsRun` 10 and `bestFitness` 0.54023 on both runs; median 1667 / 1699 ms per generation, 13.8 s total; heap peak sample 16.2 / 10.7 MiB | not committed |

## CI

The `e2e` job of `ci.yml` runs the smoke after the E2E suites (image pinned by tag and digest) and archives `k6-summary.json` (`--summary-export`) as the artifact `k6-summary`. The E2E overlay stubs Binance, so numbers there prove the thresholds hold on a small runner, not capacity.

## Not covered

- **Message bus throughput** (`/message` is service-to-service, mTLS SPIFFE): manual only, from inside the stack with `docker exec` and an SVID, like the mesh helpers of `tests/e2e/helpers.ts`. No k6 script today.
- Capacity ceilings (audit performances C1, M3, M6) are not measured yet: follow "Capacity campaign" on a production-sized host and record the results in the table.
- K8s cluster load tests.
