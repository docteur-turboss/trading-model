# Setup Guide — Local Development

## Prerequisites

| Tool                           | Version    | Usage                      |
| ------------------------------ | ---------- | -------------------------- |
| Bun                           | 1.4.5      | JS runtime + package manager (tested; same as `Dockerfile`) |
| Docker Desktop / Docker Engine | 24+        | Containerization           |
| Git                            | 2.40+      | Version control            |

---

## Local Development Setup

Follow the [quickstart](../getting-started/quickstart.md): clone, install, `.env`
(every required secret is listed in `.env.example`), start, verify. mTLS
identities come from SPIRE (ADR-0011): no certificate to create.

---

## Compose host

The long-running compose stack is changed only by the `deploy-compose.yml` workflow ([DEPLOY.md](DEPLOY.md#local-deployment-development)). Its secrets: [COMPOSE_SECRETS.md](COMPOSE_SECRETS.md). It holds no reference data and is not backed up.
