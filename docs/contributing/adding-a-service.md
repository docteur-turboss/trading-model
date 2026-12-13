# How to Add a New Service

## Directory Structure

Create `services/my-service/` with the layout of [Architecture Standards](../standards/architecture-standards.md#service-structure), `src/infrastructure/config/env.ts` validating the environment with Zod, and its `package.json` declaring every `@trading-model/*` it imports.

## Entry Point (`src/application/index.ts`)

```typescript
import { createBootstrap } from '@trading-model/runtime-http/bootstrap';
import { createServer } from './server';
import '../infrastructure/config/env';

createBootstrap({
  name: 'MyService',
  createServer,
  onStart: () => {},
  onStop: () => {},
});
```

## HTTPS Server (`src/application/server.ts`)

```typescript
import { ServiceId } from '@trading-model/primitives/primitives';
import { createServiceServer } from '@trading-model/runtime-http/service-server-factory';
import { myRoutes } from '../adapters/inbound/my.routes';
import { env } from '../infrastructure/config/env';

export function createServer() {
  return createServiceServer({
    env,
    serviceId: ServiceId.of('my-service'),
    routes: app => {
      app.use('/', myRoutes());
    },
  });
}
```

## Dockerfile

The root `Dockerfile` builds every service (`docker build --build-arg SERVICE=<name> .`): add a `build.args.SERVICE` entry in `docker-compose.build.yml`. It builds with Bun, runs on Node (why: [AGENTS.md](../../AGENTS.md#docker-compose)), pins every base image by digest, runs as `appuser`, and probes `https://localhost:3000/health/ready` with the SVID as client certificate.

## Registering in the Monorepo

Each integration point below names what fails without it. Context: the "Docker Compose" and "CI/CD" sections of [`AGENTS.md`](../../AGENTS.md).

1. `main` (or `bin` for an operator CLI) in `package.json`, every `src` file reachable from it: `bun run arch:check`; `@trading-model/*` imports declared: `bun run deps:check`
2. Name in `ServiceInstanceName` (`packages/primitives/src/service-instance-name.ts`): `parseServiceName` refuses an unknown name, at runtime only; `PLATFORM_SERVICES` (`packages/runtime-http/src/spiffe.ts`): `bun run api:check` (gateway paths)
3. Caller ACL in `packages/runtime-http/src/acl-config.ts` (`acl-config.spec.ts`); each service-to-service route has a caller in `CALLERS` of `scripts/api-contract.mjs`, a public route goes in `PUBLIC_ROUTES` of the gateway: `bun run api:check` (`bun run api:write` regenerates the OpenAPI)
4. `/metrics` route and a dependency-aware readiness check, service added to `SERVICES` of `scripts/observability-gate.mjs`: observability gate; scrape job in `observability/prometheus.yml` and the service list of `deploy/k8s/infra/monitoring-values.yaml` (no gate: check by hand)
5. Compose service with its `svid-<x>` volume (mounted read-only at `/var/run/secrets/spiffe.io`, written by the `certs` service: add `<x>` to `deploy/compose/certs.sh` and its `depends_on` `certs` `service_completed_successfully`), an `INSTANCE_ID`: CI E2E job (`up --wait` fails without them); ports on `127.0.0.1`: `bun run compose-ports:check`; the `x-logging` anchor and an `INSTANCE_ID` no other service shares: no check, verify by hand
6. An entry in `services` of `deploy/helm/trading-model/values.yaml` (config, resources, volumes) and its NetworkPolicy in `networkPolicies`, image in `deploy.yml` `IMAGES` and the `release-candidate.yml` matrices: `helm lint` (CI `k8s-overlays`), then the CI `k8s` job on kind
7. Every environment variable read by the code set by a deployment: `bun run config:check`
8. `docs/services/my-service.md`, referenced in `docs/services/README.md`

## Next Steps

[Deployment Guide](../deployment/DEPLOY.md), [CI/CD](../ci-cd/README.md).
