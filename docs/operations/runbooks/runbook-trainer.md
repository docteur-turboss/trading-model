# Runbook: Trainer Failures

No market data reaching the trainer is a different alert,
`TrainerMarketDataStale` ([runbook-market-data-stale](runbook-market-data-stale.md)):
without fresh data the training loop pauses the symbol (log `Market data is
stale: training paused`) and no session is counted at all.

## TrainingCompletionRateLow

`TrainingCompletionRateCritical` (critical, pages) is the same ratio under 50%; it inhibits the warning of the same job.

A session is counted only once it starts: a symbol skipped for lack of data or
stale data counts neither way. A failure is an exception during the GA / DQN
session (log `Training failed` with the symbol and the error): no new model
artifact, while the previous ones stay valid.

### Diagnosis

```bash
NS=trading-model
# 1. Failures and their error message
kubectl -n $NS logs deploy/trader-trainer --tail=500 | grep -E "Training failed|Training complete"

# 2. Sessions by result, and their duration
kubectl -n $NS exec prometheus-0 -c prometheus -- wget -qO- \
  'http://localhost:9090/api/v1/query?query=sum by (result) (increase(tt_training_sessions_total[1h]))'
kubectl -n $NS exec prometheus-0 -c prometheus -- wget -qO- \
  'http://localhost:9090/api/v1/query?query=histogram_quantile(0.95,sum by (le) (rate(tt_training_duration_seconds_bucket[1h])))'
# Genome evaluation time (runs in a worker thread, not an event loop signal)
kubectl -n $NS exec prometheus-0 -c prometheus -- wget -qO- \
  'http://localhost:9090/api/v1/query?query=histogram_quantile(0.99,sum by (le) (rate(tt_genome_evaluation_seconds_bucket[1h])))'

# 3. Memory and restarts (a session holds the population and the replay buffers)
kubectl -n $NS top pods -l app.kubernetes.io/component=trader-trainer
kubectl -n $NS get pods -l app.kubernetes.io/component=trader-trainer

# 4. Current status (mTLS only: use its SVID)
kubectl exec -n $NS deployment/trader-trainer -c trader-trainer -- \
  node -e "$SVID_GET" https://localhost:3000/training-status
```

Common causes:

1. **Invalid data in the buffer**: NaN or zero prices, a symbol with too few
   candles after a restore; the error names the symbol. Check the source with
   [runbook-market-data-stale](runbook-market-data-stale.md).
2. **Bad configuration after a change** of `TRAINER_*`
   (`deploy/k8s/config/trader-trainer.properties`): `TRAINER_FITNESS_TYPE`,
   `TRAINER_WALK_FORWARD_FOLDS` too high for `TRAINER_DATA_WINDOW`, population
   or generations out of range. Each Deployment revision names its own hashed
   ConfigMap (issue #410); compare two revisions:
   ```bash
   kubectl -n $NS rollout history deploy/trader-trainer
   kubectl -n $NS rollout history deploy/trader-trainer --revision=<n> | grep trader-trainer-config
   kubectl -n $NS get configmap <trader-trainer-config-hash> -o yaml
   ```
3. **Memory pressure**: `HighMemoryUsage` on `trader-trainer`, or pods
   `OOMKilled` ([runbook-service-down](runbook-service-down.md#1-oomkilled-out-of-memory)).
4. **A regression in a new image**: failures started with a deploy.

### Remediation

- Bad configuration: `kubectl -n $NS rollout undo deploy/trader-trainer`
  (the previous pod template names the previous hashed ConfigMap, kept in the
  namespace). Then fix `deploy/k8s/config/trader-trainer.properties` in Git and
  run `Deploy`. Never edit a `trader-trainer-config-*` ConfigMap in place: its
  name would then stand for two contents (a rollback to that revision would
  no longer restore it), and the next deploy overwrites the edit.
- Regression: roll back ([runbook-deployment-failure](runbook-deployment-failure.md)).
- Memory: raise the memory limit or lower `TRAINER_POPULATION_SIZE` /
  `TRAINER_EPISODES_PER_INDIVIDUAL`.
- Bad data: fix the source; the buffer refills from new candles.

## EventLoopLagHigh (trainer)

The max (`nodejs_eventloop_lag_max_seconds`, reset at each scrape) shows
isolated long blocks. The GA runs in a worker thread: a slow genome evaluation
does not block the loop. Above 10 s, `ServiceDown` and `BusDeadLetters` follow.

```bash
NS=trading-model
kubectl -n $NS exec prometheus-0 -c prometheus -- wget -qO- \
  'http://localhost:9090/api/v1/query?query=max_over_time(nodejs_eventloop_lag_max_seconds{job="trader-trainer"}[1h])'
```

Causes: DQN step, GC, JSON parsing, memory pressure, CPU limit throttling the
pod. Remediation: raise the CPU limit, lower `TRAINER_POPULATION_SIZE`.

## TrainerNoLeader

No trainer pod holds the Lease `trader-trainer`, so none trains (ADR-0058);
the read routes still answer from the stored models.
`TrainerNoLeaderProlonged` (30 min, far beyond a rollout handover): same steps.

```bash
NS=trading-model
# Holder, last renewal, transitions. A holder that is no running pod: the
# Lease expires 15 s after its last renewal and a running trainer takes it.
kubectl -n $NS get lease trader-trainer -o yaml
kubectl -n $NS get pods -l app.kubernetes.io/component=trader-trainer
# Election logs: "Trainer lease acquired", "Trainer lease unreachable",
# "Trainer stops training" (with the reason)
kubectl -n $NS logs deploy/trader-trainer -c trader-trainer --tail=200 | grep -i lease
```

Then follow
[Lease troubleshooting](runbook-market-data-stale.md#lease-troubleshooting),
with `<component>` = `trader-trainer`, Role `trader-trainer-lease`, variable
`TRAINER_LEASE_NAME`, NetworkPolicy `trader-trainer-apiserver`.

**Resolution check:** `max(tt_training_leader)` is 1 again and
`tt_training_sessions_total` grows.

## ModelArtifactWriteFailing

A best agent could not be written to `TRAINER_MODEL_DIR` (ADR-0022): it only
lives in memory and is lost at the next restart.

### Diagnosis

```bash
# 1. The write error (ENOSPC, EACCES, EROFS...)
kubectl -n $NS logs deploy/trader-trainer --tail=500 | grep -A3 "Failed to store model artifact"

# 2. The volume: mounted, writable, not full (PVC trainer-checkpoints-pvc, ReadWriteMany)
kubectl -n $NS get pvc trainer-checkpoints-pvc
kubectl exec -n $NS deployment/trader-trainer -c trader-trainer -- df -h /data/checkpoints
kubectl exec -n $NS deployment/trader-trainer -c trader-trainer -- \
  sh -c 'touch /data/checkpoints/models/.write-test && rm /data/checkpoints/models/.write-test && echo writable'

# 3. Versions already kept per symbol (TRAINER_MODEL_RETENTION, default 20)
kubectl exec -n $NS deployment/trader-trainer -c trader-trainer -- ls /data/checkpoints/models
```

Compose: same commands with `docker exec trading-trainer ...` (volume
`trainer-checkpoints`).

Common causes:

1. **Volume full** (`ENOSPC`): grow the PVC, or lower
   `TRAINER_MODEL_RETENTION`. Do not delete versions by hand while a replica
   writes: old versions are pruned after each write.
2. **Not writable** (`EACCES`, `EROFS`): `TRAINER_MODEL_DIR` points outside the
   mounted volume (root filesystem is read-only), or the volume is mounted
   read-only / with the wrong owner.
3. **PVC not bound or storage backend down**: `kubectl get pvc` not `Bound`;
   the pod events show mount errors.

### Remediation

Fix the volume, then wait for the next successful training: the new best
agent is written and the alert resolves after 30 min without error. The agent
lost meanwhile is not recoverable; a restart before the next training loses
the in-memory one too, so do not restart the trainer only to clear the alert.

## TrainerNoModelStored

**Critical (pages).** A trainer holds the Lease but stores no model, whatever
the cause (a healthy one stores one every 4 hours). It inhibits the `warning`
alerts of the same job: look at them in Prometheus.

### Diagnosis

```bash
NS=trading-model
# 1. What the sessions end with: "Training failed" (with the error), "Training
#    complete" then "Model stored" / "Failed to store model artifact" /
#    "Model not stored", or "Market data is stale: training paused"
kubectl -n $NS logs deploy/trader-trainer -c trader-trainer --tail=500 \
  | grep -E "Training failed|Training complete|Model stored|Failed to store|Model not stored|training paused"

# 2. The version that runs: compare it with the release that fixed the error
#    (Prometheus: build_info{service="trader-trainer"}, labels version + git_sha)
kubectl -n $NS get deploy trader-trainer -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
```

Compose: `docker logs trading-trainer 2>&1 | grep ...` and
`docker inspect trading-trainer --format '{{.Config.Image}} {{.Created}}'`.

| Seen | Cause and fix |
| --- | --- |
| `Training failed` on every session | Code or data error: read the error, then [TrainingCompletionRateLow](#trainingcompletionratelow). A fix merged in the repository only acts once the environment runs an image built after it: redeploy a release that contains it (Kubernetes: `deploy.yml`; Compose: [`deploy-compose.yml`](../../deployment/DEPLOY.md#local-deployment-development), never `docker compose up` on the host, ADR-0086) and check `build_info` |
| `Failed to store model artifact` | Volume: see [ModelArtifactWriteFailing](#modelartifactwritefailing) |
| `Model not stored: the best genome has no trained weights` | Every session ends without trained weights (`result="skipped"`): a training regression, check the release notes of the running version |
| `Market data is stale: training paused`, no session at all | No fresh candles: `TrainerMarketDataStale` fires too, follow [runbook-market-data-stale](runbook-market-data-stale.md) |
| No line at all | The loop does not run on the leader: the holder of the Lease is stuck (event loop, see [EventLoopLagHigh (trainer)](#eventlooplaghigh-trainer)); delete that pod to hand the Lease over |

**Resolution check:** `sum(increase(tt_model_artifacts_total{result="stored"}[9h]))`
is above 0 again; the alert resolves at the next evaluation.

## ModelBelowBuyAndHold

The last 3 stored models of a symbol have an out-of-sample Sharpe below buy and
hold on the same bars. Compare `tt_model_sharpe`, `tt_model_return`,
`tt_model_max_drawdown` with `tt_model_buy_and_hold_sharpe`; the streak
(`tt_model_below_buy_and_hold_streak`) restarts with the trainer or on a Lease
handover. No capital is at stake (no consumer trades the models yet).

### Diagnosis

```bash
# Model vs baseline, by symbol (Prometheus)
tt_model_sharpe - on (job, instance, symbol, segment) tt_model_buy_and_hold_sharpe
# The published metrics of the stored versions (newest first)
kubectl -n $NS exec deploy/trader-trainer -c trader-trainer --   ls /data/checkpoints/models/<SYMBOL>
```

Dashboard "Trader Trainer", panel "Model Sharpe vs buy and hold".

- A strong trend (buy and hold Sharpe high on the validation bars) is hard to
  beat for a model that also goes flat: look at several symbols before acting.
- Every symbol below for long: the training settings (`TRAINER_FITNESS_TYPE`,
  generations, time budget) or a regression of the release; compare with the
  `build_info` of the last good period.

### Remediation

No automatic action. Do not publish these models to a consumer. Re-run the
ADR-0030 walk-forward criteria on the symbol before any use; if the streak
follows a release, roll it back. The alert resolves at the next stored model at
or above buy and hold.

## TrainerFeatureDrift

`tt_feature_drift_score` is the largest `|live mean - model mean| / model std`
over the normalized fields, comparing the data received since the newest stored
model with its statistics (ADR-0022). The gauge keeps its value while no session
runs for the symbol.

### Diagnosis

```bash
# Which field moved: the statistics stored with the newest model
kubectl -n $NS exec deploy/trader-trainer -c trader-trainer --   sh -c 'cat /data/checkpoints/models/<SYMBOL>/$(ls /data/checkpoints/models/<SYMBOL> | tail -1)/manifest.json'   | jq .normalization
```

Compare each `mean` (and `sqrt(m2 / (count - 1))`) with the recent candles of
the symbol (MySQL `market_candles`, or the API). Price fields drift with any
lasting trend; volume or spread fields drifting point at a market regime change
or at a data problem (wrong symbol, unit change at the source).

### Remediation

A real regime change: nothing to fix, the next models train on the new data;
treat their metrics with care until the score falls back. A data problem: fix
the source (scraper, [runbook-market-data-stale](runbook-market-data-stale.md)).
The alert resolves once a session measures a score at or below 3.

## ModelPublishFailing

A model was stored but its bus publication failed (`tt_model_publish_failures_total`, by `symbol`): decision-consumer and model-evaluator do not see it. Look for `Failed to publish model` in the trader-trainer logs (Redis down: [runbook-message-bus-outage](runbook-message-bus-outage.md)). The next stored model of the symbol is published again.

## TrainerSignalReadErrors

Signal windows could not be read (`tt_signal_read_errors_total`, by `symbol`): the session trains without them. Check the signals API of financial-scraper and the trainer ACL, see [runbook-market-data-stale](runbook-market-data-stale.md).

## model-evaluator

[model-evaluator](../../services/model-evaluator.md) records one evaluation per
published model and replays it (ADR-0079). It has no alert of its own:
`ServiceTargetsMissing` covers it.

Symptom: `ServiceTargetsMissing`, or no
`model_evaluations_total{outcome="recorded"}` increase after a
`training.model.published`.

### Diagnosis

```bash
NS=trading-model
kubectl -n $NS logs deployment/model-evaluator -c model-evaluator --tail=200
kubectl -n $NS get pods -l app.kubernetes.io/component=model-evaluator
# Volume bound (PVC model-evaluations-pvc, one replica, Recreate)
kubectl -n $NS get pvc model-evaluations-pvc
```

`No manifest of` / `No weights of ... in the store` in the logs: the version is
not on the artifact volume (`TRAINER_MODEL_DIR`, ADR-0089). A checksum mismatch fails the delivery
on purpose.

### Remediation

Restart: `kubectl -n $NS rollout restart deployment/model-evaluator`. Failed
deliveries go back through the bus journal: nothing to replay by hand.

## Escalation

Warnings: handle within business hours. `TrainerNoModelStored` pages: handle it
at once. Open an incident ([incident-response.md](../incident-response.md)) if
no model has been stored for 24 hours (`increase(tt_model_artifacts_total{result="stored"}[24h]) == 0`).
