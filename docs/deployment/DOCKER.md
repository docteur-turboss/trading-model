# Docker — Standards and Configuration

## Docker Compose Services

> **Development only.** This Compose stack has no scheduled backup and no
> backup metrics. Do not store real data in it. Real data belongs in the
> [Kubernetes deployment](KUBERNETES.md) ([BACKUP_DR.md](BACKUP_DR.md#known-limits)).

The platform runs the services listed in [services/README.md](../services/README.md) (no frontend, see [ADR-0018](../adr/0018-temporary-frontend-removal.md)) plus infrastructure containers (MongoDB, MySQL, Redis, SPIRE). The exact list is `docker compose config --services`.

## Dockerfile

Every TypeScript service is built by the root [`Dockerfile`](../../Dockerfile) (`--build-arg SERVICE=<name>`). Bun builds, Node runs: Bun exposes neither the peer certificate on HTTPS request sockets nor `server.setSecureContext`, which caller identity and SVID rotation need ([ADR-0011](../adr/0011-spiffe-spire-workload-identity.md)).

---

## Edge proxy

The gateway only accepts SPIFFE mTLS clients, so nothing outside the mesh can call it directly. `edge-proxy` is the external entry point ([ADR-0018](../adr/0018-temporary-frontend-removal.md)): the official nginx image with `deploy/edge-proxy/default.conf` mounted, run as uid 101 on a read-only filesystem. It answers `/ping` and `/health/ready` itself and forwards `/v<major>/*` (`/v1`, `/v2`) to `https://api-gateway:3000` with its own SVID (`spiffe-helper-edge`, volume `svid-edge`), read on each handshake so the hourly rotation needs no reload.

```bash
curl -s http://localhost:8449/v1/trader-trainer/training-status -H "x-api-key: <secret of a GATEWAY_AUTH_TOKENS entry>"
```

---

## Images and registry

The release workflow publishes the service and tool images as `<registry>/<image>`, where `<registry>` is the repository variable `IMAGE_REGISTRY` (default `ghcr.io/<owner>`), tagged `X.Y.Z` and `latest` when it is the highest stable tag ([release.md](../contributing/release.md)). `docker-compose.yml` defaults to `ghcr.io/trading-model`, which no release publishes: set `IMAGE_REGISTRY` in `.env`, or build from sources with `-f docker-compose.yml -f docker-compose.build.yml`. `spire-agent` is never published: build it locally in both cases (`build spire-agent` with the same two files).

---

## Ports, networks, volumes and health checks

All are in [`docker-compose.yml`](../../docker-compose.yml) (`docker compose config`). Every published port is bound to `127.0.0.1`: only the Docker host reaches them, never the LAN. Loki has no authentication and the edge speaks plain HTTP. Variables come from `.env` ([`.env.example`](../../.env.example)); those written `${X:?}` are required. SVIDs reach services through the `svid-*` volumes (`TLS_*_PATH`, `/run/spire/svid`), never host certificate mounts.
