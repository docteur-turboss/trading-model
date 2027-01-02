# Cloudflare tunnel to admin-interface (ADR-0100)

Path: browser → Cloudflare Access → tunnel (`cloudflared`, outbound only) → `edge-proxy:8081` (mTLS with its SVID) → `admin-interface`. No port is opened on the box, the home IP is not exposed. `admin-interface` still checks the Access token itself (`createAccessGuard`): without a valid one it answers 403, tunnel or not.

## What the owner creates

1. Networking → Tunnels → create a tunnel. Copy its **token** from the Docker command shown, without running it.
2. In the tunnel, Routes → Add route → Published application: hostname (e.g. `admin.<domain>`) with service `HTTP` `edge-proxy-admin:8081`. Nothing else.
3. Zero Trust → Access → the application of that hostname (already made, #5353): policy = the owner's address only.
4. Put the token in the encrypted secrets of the environment as `CLOUDFLARED_TUNNEL_TOKEN` (`secrets.md`); the `CF_ACCESS_*` values stay as they are.
5. Set `tunnel.image` (chart values of the environment) to the `cloudflare/cloudflared` image pinned by digest (`name:tag@sha256:...`).
6. Release. Check: `kubectl -n trading-model-staging get deploy cloudflared`, then open the hostname.

## Rules

- No token or no `tunnel.image`: no `cloudflared` pod, no `edge-proxy-admin` Service; the rest is unchanged.
- NetworkPolicy: `cloudflared` has no ingress and reaches only `edge-proxy:8081` and Cloudflare (TCP 7844, `--protocol http2`). `edge-proxy:8081` proxies every host and path to `admin-interface`, never to `api-gateway` or other services.
- Rotate the token: create a new one in the dashboard, replace the secret, release.
