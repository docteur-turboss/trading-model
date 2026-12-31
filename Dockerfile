# =============================================================================
#  Dockerfile — every service image
#  docker build --build-arg SERVICE=<name> .   (context: monorepo root)
#  Multi-stage: deps → build → runtime
# =============================================================================

# ── Stage 1: Install production dependencies ────────────────────────────────
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY patches/ patches/
COPY packages/ packages/
COPY services/ services/
# --ignore-scripts: the root "prepare" script runs husky, a dev dependency absent here.
# Hoisted: the runtime stage only copies the root node_modules, and bun >= 1.3
# links workspaces in isolated mode (per-workspace node_modules) by default.
RUN bun install --frozen-lockfile --production --ignore-scripts --linker hoisted

# ── Stage 2: Build shared packages + service ────────────────────────────────
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS build
ARG SERVICE
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY patches/ patches/
COPY packages/ packages/
COPY services/ services/
RUN bun install --frozen-lockfile --ignore-scripts --linker hoisted
RUN bun run build
WORKDIR /app/services/${SERVICE}
RUN bun run build

# ── Stage 3: Runtime image ──────────────────────────────────────────────────
# Node runtime: Bun exposes neither the peer certificate on HTTPS request
# sockets nor server.setSecureContext, which SPIFFE mTLS (ADR-0011) relies on
# for caller identity and SVID rotation.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
ARG SERVICE
WORKDIR /app
# npm/npx are unused at runtime; their bundled deps (undici, brace-expansion) trip the release scan (ADR-0038).
# apk upgrade: Alpine fixes (openssl CVE-2026-124709) land before the pinned base digest is rebuilt.
RUN apk upgrade --no-cache && apk add --no-cache tini && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Owned by appuser at copy time: a `chown -R /app` afterwards rewrites every
# file of node_modules into a second layer (twice the size, and a step slow
# enough to stall the build).
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
COPY --chown=appuser:appgroup --from=deps /app/node_modules ./node_modules
COPY --chown=appuser:appgroup --from=build /app/packages ./packages
COPY --chown=appuser:appgroup --from=build /app/services/${SERVICE}/package.json ./services/${SERVICE}/
COPY --chown=appuser:appgroup --from=build /app/services/${SERVICE}/dist ./services/${SERVICE}/dist
COPY --chown=appuser:appgroup deploy/probe.js ./probe.js
# Read by admin-interface (GET /api/alerts); checked by scripts/observability-gate.mjs.
COPY --chown=appuser:appgroup deploy/k8s/infra/config/alert-texts.yml ./alert-texts.yml
RUN chown appuser:appgroup /app
# A named volume copies the owner of its mount point: without this, compose mounts the data dir root-owned (EACCES on mkdir).
# trader-trainer checkpoints (ADR-0022), model-evaluator, risk-execution.
RUN mkdir -p /data/checkpoints /data/risk-execution && chown appuser:appgroup /data/checkpoints /data/risk-execution
ARG BUILD_VERSION=dev
ARG GIT_SHA=unknown
ENV BUILD_VERSION=$BUILD_VERSION GIT_SHA=$GIT_SHA SERVICE=$SERVICE
USER appuser

EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --retries=3   CMD node /app/probe.js https://localhost:3000/health/ready
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sh", "-c", "exec node services/$SERVICE/dist/application/index.js"]
