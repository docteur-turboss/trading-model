# SQL migrations runner for the db-migrate / db-migrate-down Jobs
# (deploy/k8s/jobs) and the compose `migrate` service, released as
# ghcr.io/trading-model/db-migrate: scripts/migrate.mjs, scripts/migrations and
# mysql2 locked by deploy/migrate/bun.lock. Nothing is installed at run time.
# Build from the repository root: docker build -f deploy/migrate/Dockerfile .
# Alpine: the Debian base ships apt, libzstd and the like, whose CVEs failed the release scan twice (v3.2.1, then v3.2.2 in CI).
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
WORKDIR /app
# Alpine fixes (openssl CVE-2026-124709) land before the pinned base digest is rebuilt (release scan, ADR-0038).
RUN apk upgrade --no-cache
COPY deploy/migrate/package.json deploy/migrate/bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY scripts/migrate.mjs ./
COPY scripts/migrations ./migrations
USER bun
ENTRYPOINT ["bun", "/app/migrate.mjs"]
CMD ["up"]
