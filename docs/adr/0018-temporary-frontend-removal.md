# ADR-0018: Temporary Removal of the Admin Frontend (`admin-interface`)

**Status:** Superseded by [ADR-0100](./0100-admin-interface-for-the-owner.md)
**Date:** 2026-10
**Related:** [ADR-0011](./0011-spiffe-workload-identity.md), ADR-0012 (deleted)
**Verified by:** `bun run api:check`

Superseded by [ADR-0100](./0100-admin-interface-for-the-owner.md): `admin-interface` is back, for the owner only. Only decision 2 below still holds.

## Decision

2. **Keep the gateway entry point as a separate `edge-proxy`.** It is the official nginx image (pinned by digest) with one config, `deploy/helm/trading-model/files/edge-proxy/default.conf`, shared by compose (mounted file) and K8s (ConfigMap of the Helm chart). It serves `/ping`, `/health/ready` and `/v1/*` → api-gateway, nothing else. It has its own SPIFFE identity `edge-proxy`, which replaces `admin-interface` in the gateway ACL and in `PLATFORM_SERVICES`. It runs non-root on a read-only filesystem and reads its SVID on each handshake (a variable in the certificate path), so rotation works. Compose publishes it on host port `EDGE_PORT` (8449). In K8s the public API Ingress (`api.` host, TLS at the controller) points at it, and the kind smoke test reaches it through `port-forward`.
