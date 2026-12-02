# Setup Guide — Local Development

## Prerequisites

| Tool                           | Version    | Usage                      |
| ------------------------------ | ---------- | -------------------------- |
| Bun                           | 1.4.5      | JS runtime + package manager (tested; same as `Dockerfile`) |
| Docker Desktop / Docker Engine | 24+        | Containerization           |
| Git                            | 2.40+      | Version control            |

Verify installed versions:

```bash
bun --version      # 1.4.5 (tested; same as Dockerfile)
docker --version   # ≥ 24.x
git --version      # ≥ 2.40
```

---

## Local Development Setup

> **Development only.** The Docker Compose stack has no scheduled backup and no
> backup metrics ([BACKUP_DR.md](BACKUP_DR.md#known-limits)). Do not store real
> data in it. Real data belongs in the Kubernetes deployment.

Follow the [quickstart](../getting-started/quickstart.md): clone, install, `.env`
(every required secret is listed in `.env.example`), start, verify. mTLS
identities come from SPIRE (ADR-0011): no certificate to create.

---

## Compose host

The long-running compose stack is a deployed environment: only the `deploy-compose.yml` workflow changes it, from a release tag, on the self-hosted runner ([ADR-0086](../adr/0086-compose-stack-deployed-by-ci-from-released-images.md), [DEPLOY.md](DEPLOY.md#local-deployment-development)). No `git clone` + `docker compose up` on the host. Its secrets: [COMPOSE_SECRETS.md](COMPOSE_SECRETS.md). It holds no reference data and is not backed up.
