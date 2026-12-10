# ADR-0086: The Compose Stack Is Deployed by the CI From Released Images

**Status:** Deprecated
**Date:** 2026-11 (issue #2312; context: #358, #1903, #1906)
**Related:** [ADR-0011](./0011-spiffe-spire-workload-identity.md) (SPIRE), [ADR-0041](./0041-least-privilege-deploy-identities.md) (deploy identities); ADR-0040 (migrations expand/contract)
**Retired:** 2026-12-09 by the owner (issue #3535, option B). The `deploy-compose.yml` workflow never succeeded on the host (two failed runs on 2026-11-22, none since), and no compose target is planned. The workflow, `COMPOSE_SECRETS.md` and `scripts/compose-secrets.sh` are removed; Compose stays a local development stack, disposable and not backed up. The split between `docker-compose.yml` (released images) and `docker-compose.build.yml` (builds) is kept.

## Decision

- Compose is a **deployed environment**, next to `staging` (kind) and production (K8s), changed only by the `deploy-compose.yml` workflow on the self-hosted runner. It differs from `staging`: same host, plain Docker, project `trading-model`, its volumes kept across releases only so a redeploy does not re-trigger collection: they hold no reference data (audit trail, market history live in K8s) and are not backed up, so the stack stays disposable.
- `docker-compose.yml` has no `build:`: it names the released images. `docker-compose.build.yml` adds the builds (local dev, CI E2E).
- The workflow resolves the tag to digests (failing before any change), unpacks the tag below `COMPOSE_RELEASES_DIR`, runs `spire-bootstrap` then the migration then `up -d --wait`, smoke-tests through `edge-proxy`, and on failure reruns `spire-bootstrap`, then redeploys the images (kept under a local `trading-model-rollback/<service>:prev` tag) and the directory recorded before. The first run therefore rolls back to the operator's clone `trading-model-release`, which is then retired.
- `spire-agent` is not released (SPIRE binaries on alpine, `deploy/spire`): the workflow builds it from the tag, so it stays out of the release matrices. Accepted gap to the issue: this service has a tag, not an `@sha256:` digest.
- K8s and kind are unchanged. Secrets: `deploy/compose/secrets.env.age`, decrypted by the workflow (`COMPOSE_SECRETS.md`, removed); the host `.env` (`COMPOSE_ENV_FILE`) is the fallback until it is committed.
- Accepted gap to #2313 criterion 2: `secrets.env.age` is read from the tag checkout and is not verified by cosign (no `compose-bundle`); only images are. Mitigation: protected `v*` tags and review of the file.
