# Local service development

How to change one service and see it run. Supported method: **rebuild that service's container in the Compose stack**. Running a service outside a container (`bun run dev`) is **not supported**, for any service (listed in [services/README.md](../services/README.md)): they all share the same `dev` script and the same TLS requirement.

A service needs the SPIRE SVID files of `/run/spire/svid` (ADR-0011), which only its `spiffe-helper-<x>` sidecar writes; nothing issues local SVIDs.

## The loop: edit, rebuild, read logs

Prerequisites: Docker, `.env` from `.env.example` (see [Quick Start](quickstart.md#step-0-create-env)). On Git Bash for Windows, prefix with `MSYS_NO_PATHCONV=1` if a path argument is rewritten.

```bash
# 1. First time: start the service. Compose starts its depends_on chain
#    (SPIRE, spiffe-helper-<x>, redis, ...) by itself.
docker compose -p tm -f docker-compose.yml -f docker-compose.build.yml up -d --build <service>

# 2. Edit code, then rebuild and restart only that service
docker compose -p tm -f docker-compose.yml -f docker-compose.build.yml up -d --build --no-deps <service>

# 3. Follow its logs
docker compose -p tm logs -f --tail 100 <service>

# 4. Check health
docker compose -p tm ps <service>
```

The SVID volume survives a rebuild, so the service keeps its identity. If the image is unchanged, Compose leaves the container running.

Step 1 also starts SPIRE, the service's own `spiffe-helper-<x>` sidecar and its `depends_on` chain from `docker-compose.yml` (preview: `docker compose up --dry-run <service>`).

Use `--no-deps` only after step 1 has run once; with it Compose does not start missing dependencies.

## Debugging

- Raise verbosity: set `LOG_LEVEL=debug` in `.env`, then `docker compose -p tm up -d --no-deps <service>`. At the default `info` level a healthy `api-gateway` prints nothing.
- Shell in: `docker compose -p tm exec <service> sh`.
- `curl` from the host fails (no SVID). For health, call the plain-HTTP port 3001 from inside the container (no SVID). Other routes need the container's SVID (`SVID_GET` in [on-call.md](../operations/on-call.md#health-check-endpoints)). The Compose healthcheck itself runs `node /app/probe.js https://localhost:3000/health/ready`.

  ```bash
  docker compose -p tm exec <service> wget -qO- http://localhost:3001/health/ready
  ```

  Gateway routes from outside go through `edge-proxy` on port 8449 (see [Quick Start](quickstart.md)).
- Unit tests need no stack: `bun run --filter <package-name> test` (`trader-trainer` is its package name).

## One Compose stack at a time

`docker-compose.yml` sets fixed `container_name: trading-*`. Two stacks, even with different `-p` names, cannot coexist: the second `up` fails with `Conflict. The container name "/trading-redis" is already in use`. If you started the [Quick Start](quickstart.md) stack (no `-p`), run `docker compose down` on it first, or use that stack for this loop and drop `-p tm` from the commands (the project name must be the same on every command).

## Cleanup

Docker Desktop's disk fills quickly. When done:

```bash
docker compose -p tm down -v --rmi local
```

## `DNS_NAME_MAP`

Only for deployments where service hostnames do not resolve through Docker or Kubernetes DNS: a JSON object mapping a name to an address, see [ENV.md](../deployment/ENV.md). The Compose stack does not need it.
