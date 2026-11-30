// Adapts the rendered staging overlay (stdin) to a single kind node (stdout):
//   - drops VerticalPodAutoscalers (kind has no VPA CRD)
//   - drops HorizontalPodAutoscalers: the staging replicas (1) apply, no
//     metrics-server is needed
//   - replaces the SealedSecret trading-model-secrets with a Secret of test
//     values: kind has neither the controller nor its key (issue #417)
//   - uses the images loaded into the node (imagePullPolicy IfNotPresent)
//   - divides CPU requests by 4: the stack must fit a 4-vCPU CI runner; this
//     test checks behaviour, not capacity
//   - points the scraper at the in-cluster Binance stub
//   - scrapes every 10 s instead of every minute (collector handover gap)
//   - turns off the collection of the signal registry sources (real public
//     APIs, ADR-0036)
//   - sends the Pushover pages to the in-cluster alert sink (webhook)
//   - drops every internet egress rule (`ipBlock` 0.0.0.0/0) of the
//     NetworkPolicies: fail closed, a new outside call is refused in CI
//     instead of reaching the real service
//   - keeps 100 % of the traces: verify_traces needs the api-gateway and
//     trader-trainer spans of one request, the 20 % sampler makes it random
//   - CI_RENDER_HA=1 (the 3-node group, issue #2657): Redis and its sentinels at 3 pods spread
//     over the nodes (DoNotSchedule) and JOURNAL_MIN_REPLICAS=1, as the production overlay
//   - suspends the CronJobs: a cluster kept after the test must not run the
//     nightly backup on the host disk (the drill starts its job by hand)
// Usage: kubectl kustomize ... | node tests/k8s/ci-render.mjs > out.yaml
import { readFileSync } from "node:fs";

const DROPPED_KINDS = /^kind: (VerticalPodAutoscaler|HorizontalPodAutoscaler)$/m;

function _quarterCpu(_match, indent, value, unit) {
	const millis = unit === "m" ? Number(value) : Number(value) * 1000;
	return `${indent}cpu: ${Math.max(1, Math.round(millis / 4))}m`;
}

// CI_RENDER_SCOPES: release N-1 predates the risk:admin scope and refuses it.
// Public test values, for the throwaway kind cluster only (run-kind.sh API_KEY).
const TEST_SECRET = `apiVersion: v1
kind: Secret
metadata:
  name: trading-model-secrets
  namespace: trading-model-staging
  labels:
    app.kubernetes.io/part-of: trading-model
type: Opaque
stringData:
  AUTH_TOKENS: dev:${process.env.CI_RENDER_SCOPES ?? "read+dlq:write+risk:admin"}:dev-token-0123456789abcdef0123456789abcdef
  SIGNING_SECRET: dev-signing-0123456789abcdef0123456789abcdef
  SERVICE_BOOTSTRAP_TOKEN: dev-bootstrap-change-me
  MYSQL_ROOT_PASSWORD: dev-mysql-root
  MYSQL_PASSWORD: dev-mysql
  MYSQL_MIGRATE_PASSWORD: dev-mysql-migrate
  MYSQL_RETENTION_PASSWORD: dev-mysql-retention
  MYSQL_EXPORTER_PASSWORD: dev-mysql-exporter
  # Read only by release N-1 (development carries #822) until ADR-0065 ships; drop with the N-1 that lacks it.
  MYSQL_SPIRE_PASSWORD: dev-mysql-spire
  # Read only by release N-1 (message-manager, dlq-service, mongo-dlq); drop once N-1 is the release after #1241.
  DLQ_AUTH_HMAC_SECRET: dev-dlq-hmac-0123456789abcdef0123456789abcdef
  REDIS_MESSAGE_MANAGER_PASSWORD: dev-redis-message-manager-password
  REDIS_DLQ_PASSWORD: dev-redis-dlq-password
  MONGO_DLQ_PASSWORD: dev-mongo-dlq-password
  MONGO_DLQ_KEYFILE: devMongoDlqKeyfile0123456789abcdefghijkl
  GRAFANA_PASSWORD: dev-grafana
  REDIS_INTERNAL_PASSWORD: dev-redis-internal-password
  # Read by release N-1 (v3.4.1) manifests: drop once N-1 is a release without them.
  REDIS_DISCOVERY_PASSWORD: dev-redis-discovery-password
  REDIS_AUDIT_LOGGER_PASSWORD: dev-redis-audit-logger-password
  REDIS_RISK_EXECUTION_PASSWORD: dev-redis-risk-execution-password
  REDIS_DECISION_CONSUMER_PASSWORD: dev-redis-decision-consumer-password
  REDIS_TRADER_TRAINER_PASSWORD: dev-redis-trader-trainer-password
  REDIS_MODEL_EVALUATOR_PASSWORD: dev-redis-model-evaluator-password
  REDIS_EXPORTER_PASSWORD: dev-redis-exporter-password
  MONGO_ROOT_PASSWORD: dev-mongo-root-password
  MONGO_EXPORTER_PASSWORD: dev-mongo-exporter-password
  MONGO_BACKUP_PASSWORD: dev-mongo-backup-password
  MONGO_AUDIT_PASSWORD: dev-mongo-audit-password
  MONGO_AUDIT_KEYFILE: devMongoAuditKeyfile0123456789abcdefghij
`;

// `--secret`: that Secret alone, the stand-in for the SealedSecret file deploy.yml
// passes to run-migrations.sh as SEALED_SECRETS_FILE (run-kind.sh, issue #698).
if (process.argv.includes("--secret")) {
	process.stdout.write(TEST_SECRET);
	process.exit(0);
}

function adapt(manifest) {
	return manifest
		.replace(/imagePullPolicy: Always/g, "imagePullPolicy: IfNotPresent")
		.replace(
			/(requests:\n\s+)cpu: "?(\d+(?:\.\d+)?)(m?)"?/g,
			(match, head, value, unit) => _quarterCpu(match, head, value, unit)
		)
		// kustomize drops the quotes of the ConfigMap value.
		.replace(
			/BINANCE_BASE_URL: "?https:\/\/api\.binance\.com"?/g,
			'BINANCE_BASE_URL: "http://binance-stub:3000"'
		)
		// Pages to the alert sink: api.pushover.net is unreachable from CI, and a
		// failed page fires AlertmanagerNotificationsFailing, critical, so paged
		// again. Alertmanager has no setting for the Pushover endpoint (its `url`
		// is a link shown in the message), so the receiver becomes a webhook.
		.replace(
			/^( +)pushover_configs:\n(?:\1 .*\n)*/m,
			(_block, i) =>
				`${i}webhook_configs:\n${i}  - ${PUSHOVER_SINK}\n` +
				`${i}    send_resolved: true\n`
		)
		// A cycle every 10 s (the E2E overlay's), so the collector handover gap
		// measured by run-kind.sh (ADR-0057, < 30 s) is not hidden by the 1 min cadence.
		.replace(/SCRAPE_INTERVAL: '\*\/1 \* \* \* \*'/g, "SCRAPE_INTERVAL: '*/10 * * * * *'")
		.replace(
			/SIGNAL_COLLECTION_ENABLED: "?true"?/g,
			'SIGNAL_COLLECTION_ENABLED: "false"'
		)
		.replace(/sampling_percentage: 20$/gm, "sampling_percentage: 100")
		// An egress item: "  - " then its lines indented by 4 or more (kustomize layout).
		.replace(/^ {2}- .*\n(?: {4}.*\n)*/gm, (item) =>
			item.includes("cidr: 0.0.0.0/0") ? "" : item
		);
}

// A silent miss sends the scraper to the real Binance (HTTP 451 from CI).
const STUB_URL = 'BINANCE_BASE_URL: "http://binance-stub:3000"';
// Same for the signal sources: real public APIs, never called from CI runners.
const NO_SIGNALS = 'SIGNAL_COLLECTION_ENABLED: "false"';
const PUSHOVER_SINK = "url: http://alert-sink:8080/pushover";

const documents = readFileSync(0, "utf8")
	.split(/^---$/m)
	.filter((doc) => !DROPPED_KINDS.test(doc))
	.map((doc) => (/^kind: SealedSecret$/m.test(doc) ? `
${TEST_SECRET}` : doc))
	.map((doc) => (process.env.CI_RENDER_HA === "1" ? haPatch(doc) : doc))
	.map((doc) => (/^kind: CronJob$/m.test(doc) ? doc.replace(/^spec:\n/m, "spec:\n  suspend: true\n") : doc));
// shortcut: textual patch of the rendered YAML, like adapt(); the staging overlay pins these to 1.
function haPatch(doc) {
	if (/^kind: StatefulSet$/m.test(doc) && /^ {2}name: redis(-sentinel)?$/m.test(doc)) {
		const component = doc.match(/^ {2}name: (redis(?:-sentinel)?)$/m)[1];
		return doc
			.replace(/^( {2}replicas:) 1$/m, "$1 3")
			.replace(
				/^( {6})terminationGracePeriodSeconds:/m,
				`$1topologySpreadConstraints:
$1  - maxSkew: 1
$1    topologyKey: kubernetes.io/hostname
$1    whenUnsatisfiable: DoNotSchedule
$1    labelSelector:
$1      matchLabels:
$1        app.kubernetes.io/component: ${component}
$1terminationGracePeriodSeconds:`
			);
	}
	return /^ {2}name: (message-manager|audit-logger|trader-trainer|model-evaluator)-config-/m.test(doc)
		? doc.replace(/^ {2}JOURNAL_MIN_REPLICAS: .*\n/m, "").replace(/^data:\n/m, 'data:\n  JOURNAL_MIN_REPLICAS: "1"\n')
		: doc;
}

const rendered = adapt(documents.join("---"));
if (!rendered.includes(STUB_URL) || /BINANCE_BASE_URL: "?https:/.test(rendered)) {
	process.stderr.write("ci-render: BINANCE_BASE_URL not pointed at the stub\n");
	process.exit(1);
}
if (!rendered.includes(NO_SIGNALS) || /SIGNAL_COLLECTION_ENABLED: "?true/.test(rendered)) {
	process.stderr.write("ci-render: SIGNAL_COLLECTION_ENABLED not turned off\n");
	process.exit(1);
}
const PAGED = /name: critical-receiver/.test(rendered);
if (
	/pushover_configs:/.test(rendered) ||
	(PAGED && !rendered.includes(PUSHOVER_SINK))
) {
	process.stderr.write("ci-render: Pushover not pointed at the alert sink\n");
	process.exit(1);
}
if (/^kind: SealedSecret$/m.test(rendered)) {
	process.stderr.write("ci-render: a SealedSecret is left\n");
	process.exit(1);
}
if (rendered.includes("0.0.0.0/0")) {
	process.stderr.write("ci-render: an internet egress rule is left\n");
	process.exit(1);
}
process.stdout.write(rendered);
