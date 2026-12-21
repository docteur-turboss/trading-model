# Docker — Standards and Configuration

## Docker Compose Services

> **Development only.** This Compose stack has no scheduled backup and no
> backup metrics. Do not store real data in it. Real data belongs in the
> [Kubernetes deployment](KUBERNETES.md) ([BACKUP_DR.md](BACKUP_DR.md#known-limits)).

The platform runs the services listed in [services/README.md](../services/README.md) plus infrastructure containers (MySQL, Redis, the one-shot `certs` job). The exact list is `docker compose config --services`.

## Dockerfile

Every TypeScript service is built by the root [`Dockerfile`](../../Dockerfile) (`--build-arg SERVICE=<name>`). Bun builds, Node runs (SVID handling, [ADR-0011](../adr/0011-spiffe-workload-identity.md)).

---

## Edge proxy

`edge-proxy` is the external entry point ([ADR-0018](../adr/0018-temporary-frontend-removal.md)): the official nginx image (digest-pinned) with `deploy/helm/trading-model/files/edge-proxy/default.conf` mounted (shared with K8s, ConfigMap of the chart), run as uid 101 on a read-only filesystem. It answers `/ping` and `/health/ready` itself and forwards `/v<major>/*` (`/v1`, `/v2`) to `https://api-gateway:3000` with its own SVID (volume `svid-edge`), read on each handshake so a renewal needs no reload.

```bash
curl -s http://localhost:8449/v1/trader-trainer/training-status -H "x-api-key: <secret of a GATEWAY_AUTH_TOKENS entry>"
```

---

## Images and registry

Published tags and registry: [release.md](../contributing/release.md#2-workflow-release). `docker-compose.yml` defaults to `ghcr.io/docteur-turboss` (this repository's releases); from a fork, set `IMAGE_REGISTRY` in `.env`. To build from sources instead, use `-f docker-compose.yml -f docker-compose.build.yml`.

---

## Ports, networks, volumes and health checks

All are in [`docker-compose.yml`](../../docker-compose.yml) (`docker compose config`). Every published port is bound to `127.0.0.1`: only the Docker host reaches them, never the LAN. Loki has no authentication and the edge speaks plain HTTP. Variables come from `.env` ([`.env.example`](../../.env.example)), except the behaviour options of the services, versioned in [`deploy/compose/services.env`](../../deploy/compose/services.env) (override: `TRAINER_GENERATIONS=5 docker compose up -d`, or a line in `.env`); those written `${X:?}` are required.
