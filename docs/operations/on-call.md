# On-Call Procedures

Severity levels (L1 to L4), the incident lifecycle, the post-mortem and the regulatory notifications (GDPR 72 h, MiFID II) are defined once, in the [Incident Response Policy](../compliance/incident-response-policy.md): assess the level with its §2, follow its §4 when personal or regulated data is involved (every personal data breach goes in the [breach register](../compliance/breach-register.md)).

```bash
NS=trading-model-staging
```

## Responsibilities

Single maintainer, best effort: no second person or on-call tool exists.

1. Respond to alerts as fast as possible (target 15 min L1, 1 hour L2, no guarantee outside working hours: see [slo.md](slo.md#outside-working-hours))
2. Acknowledge `critical` alerts in Pushover
3. Triage following the matching runbook (a recent deploy: roll back first, [DEPLOY.md](../deployment/DEPLOY.md#rollback)), keep the incident timeline for the post-mortem

Daily: open incidents, dashboard anomalies, `Watchdog` reaches the dead man's switch.

## Escalation and channels

| Channel | Role |
| ------- | ---- |
| Pushover, every `critical` alert (`deploy/k8s/infra/config/alertmanager.yml`) | Best effort; no automatic escalation if unacknowledged |
| Dead man's switch (`Watchdog`, `DEADMAN_URL`) | Notifies when alerting itself is down |
| Security incident: private reporting in [SECURITY.md](../../SECURITY.md) | Acknowledgement within 72 hours |

Slack, Pushover and the dead man's switch only ([ALERTING.md](ALERTING.md)); the owner picks a coordination channel per incident and records it in the post-mortem. Contact details are never committed. Before closing an incident: runbook and monitoring gaps fixed, regulatory notification assessed (policy §4).

## Quick Reference

### Health check endpoints

Probe each service from inside its own container, on the plain-HTTP port 3001
([ADR-0091](../adr/0091-plain-http-probe-listener.md)): no client certificate needed.

| Service           | Route           | Compose container   |
|-------------------|-----------------|---------------------|
| api-gateway       | `/ping`         | `trading-gateway`   |
| audit-logger      | `/ping`         | `trading-audit`     |
| financial-scraper | `/ping`         | `trading-scraper`   |
| trader-trainer    | `/ping`         | `trading-trainer`   |
| model-evaluator   | `/ping`         | `trading-model-evaluator` |
| risk-execution    | `/ping`         | `trading-risk-execution` |
| decision-consumer | `/health/ready` | `trading-decision-consumer` |

Service images have no `curl`. Port 3000 only accepts mTLS clients: for its routes, define `SVID_GET` once in your shell (arguments after the URL: method, headers as JSON, body; exit 1 on a status ≥ 300).

```bash
SVID_GET='const f=require("fs"),d="/var/run/secrets/spiffe.io/",[u,m,h,b]=process.argv.slice(1);const q=require("https").request(u,{method:m||"GET",headers:JSON.parse(h||"{}"),cert:f.readFileSync(d+"tls.crt"),key:f.readFileSync(d+"tls.key"),ca:f.readFileSync(d+"ca.crt"),servername:u.includes("//localhost")?process.env.SERVICE_NAME:void 0},r=>{r.pipe(process.stdout);process.exitCode=r.statusCode<300?0:1});q.on("error",e=>{console.error(e.message);process.exit(1)});q.end(b)'

# Prometheus instant query (runbooks call it with the PromQL as argument)
PROMQ() { kubectl -n "$NS" exec prometheus-server-0 -c prometheus-prometheus -- wget -qO- "http://localhost:9090/api/v1/query?query=$1"; }

# Health, Kubernetes (<service> and <route> from the table; statefulset/<service> for trader-trainer and risk-execution)
kubectl exec -n "$NS" deployment/<service> -c <service> -- \
  wget -qO- http://localhost:3001/<route>

# Health, Docker Compose (<container> and <route> from the table)
docker exec <container> wget -qO- http://localhost:3001/<route>

# edge-proxy is plain HTTP inside the cluster / stack (no client certificate)
kubectl port-forward -n "$NS" svc/edge-proxy 8449:8080 &   # Kubernetes
curl -sf http://localhost:8449/ping   # Kubernetes (port-forward) or Compose (host port EDGE_PORT)
```

### Writing a workload

The admission policy `trading-model-spiffe` refuses any workload write (`rollout restart`, `patch`, `create job`, `set env`) not made as `trading-model-deployer`, `system:masters` included. Runbook commands carry `--as=trading-model-deployer`; the caller needs the `impersonate` right on it.

### Key dashboards

| Tool         | Kubernetes (`kubectl port-forward -n "$NS" ...`) | Docker Compose (host port)       |
|--------------|-----------------------------------------------------------|----------------------------------|
| Grafana      | `svc/grafana 3000:3000` then http://localhost:3000        | http://localhost:3001 (`GRAFANA_PORT`)       |
| Jaeger       | `svc/jaeger 16686:16686` then http://localhost:16686      | http://localhost:16686 (`JAEGER_PORT`)       |
| Prometheus   | `svc/prometheus 9090:9090` then http://localhost:9090     | http://localhost:9090 (`PROMETHEUS_PORT`)    |
| Alertmanager | `svc/alertmanager 9093:9093` then http://localhost:9093   | http://localhost:9093 (`ALERTMANAGER_PORT`)  |

### Silence an alert (maintenance)

Silence in Alertmanager only, with `amtool` inside its pod or container.

```bash
# Kubernetes
AM="kubectl exec -n "$NS" statefulset/alertmanager -c alertmanager --"
# Docker Compose
AM="docker exec trading-alertmanager"

$AM amtool silence add alertname=<AlertName> --duration=30m   --comment="<why>" --author=<who> --alertmanager.url=http://localhost:9093
$AM amtool silence query --alertmanager.url=http://localhost:9093            # list
$AM amtool silence expire <silence-id> --alertmanager.url=http://localhost:9093  # lift early
```

Without `amtool`: `kubectl port-forward -n "$NS" svc/alertmanager 9093:9093`
then `POST http://localhost:9093/api/v2/silences` (or the UI).

Never silence `Watchdog`: the dead man's switch would read it as "alerting is down".
