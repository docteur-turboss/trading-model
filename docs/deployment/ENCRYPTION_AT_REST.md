# Encryption at Rest

Community editions only: no database-level encryption. Backups are encrypted
with age (`scripts/backup-lib.sh`, image `backup-tools`), from the moment a dump
is written, in the cluster and off-site: a leaked bucket or a compromised
provider reads nothing without the private key, kept off the cluster. Host disk
encryption (LUKS2 + Tang, which never runs on the host it unlocks) belongs to the production host, recreated with it once
ADR-0098 is decided; the local staging disks are not encrypted by the repository.

## Backups: age

Every backup file is piped through [age](https://age-encryption.org) while it
is written (`scripts/backup-lib.sh`): no plaintext dump reaches a disk, in the
cluster or off-site. Files get the `.age` suffix. Only **public** keys are
configured; private keys never enter the cluster.

### Keys

```bash
age-keygen -o operator-key.txt   # private key: operator's password manager
age-keygen -o escrow-key.txt     # private key: the owner's password manager (see Key custody)
# Public keys: age1...           # both go to BACKUP_AGE_RECIPIENTS
```

Any one private key of `BACKUP_AGE_RECIPIENTS` (space or newline separated)
decrypts every file. Production needs **at least two distinct recipients**
(issue #327), enforced twice: the backup job writes nothing below
`BACKUP_MIN_RECIPIENTS` (alert `BackupUnencrypted`), and
`scripts/backup-recipients-check.sh` fails the production deploy before any
change (staging only warns).

### Key custody

Two key pairs, two holders (ADR-0034). No private key ever enters the
cluster or the repository.

| Key | Holder | Where the private key lives | Used for |
| --- | --- | --- | --- |
| Operator | the on-call operator (Platform team) | the team password manager, entry `trading-model backup age operator` | day-to-day restores, the drills; quarterly manual check |
| Escrow | the project owner (and one named deputy) | the owner's password manager (Bitwarden, the reference copy); a copy in the secret `BACKUP_ESCROW_AGE_IDENTITY` of the GitHub environment `backup-key-check`, which cannot be read back | the restore after the loss of the operator key; the weekly automated check |

**No offline copy (accepted 2026-12-13, DR tabletop of issue #1136).** ADR-0034
§ 5 plans an offline copy (safe, encrypted USB); none exists. The password
manager holds the only readable copy: every restore depends on access to it
(master password and second factor, recovery codes held by the owner).

**Weekly automated check of the escrow key** (`.github/workflows/backup-key-check.yml`,
Monday 07:00 UTC, and on demand from the Actions tab). It runs
`verify-backup-key.sh --offsite` with the escrow key in the `backup-tools`
image. Set up the GitHub environment `backup-key-check` once
(Settings → Environments):

- Protect the environment **before** storing the escrow key:
  [DEPLOY.md, Prerequisites (secrets)](DEPLOY.md#prerequisites-secrets).
- Secret `BACKUP_ESCROW_AGE_IDENTITY`: the whole content of
  `escrow-key.txt` (the `AGE-SECRET-KEY-1…` line, comments allowed).
- Secrets `BACKUP_S3_READ_ACCESS_KEY_ID` / `BACKUP_S3_READ_SECRET_ACCESS_KEY`:
  credentials of the off-site bucket with **list and get only** (no put, no
  delete), distinct from the backup job's.
- Variables `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, and for a non-AWS store
  `BACKUP_S3_ENDPOINT`, `BACKUP_S3_PROVIDER` (same values as production).
- Until a production bucket exists (issue #1135), the store checked is the
  MinIO of the local kind staging, through its self-hosted runner
  ([STAGING_LOCAL.md](STAGING_LOCAL.md#runner-isolation)): repository variable
  `BACKUP_KEY_CHECK_RUNNER=trading-staging`, MinIO user `staging-keycheck`
  (list and get on `trading-staging-backup`), variables of the environment
  `staging`. For production, delete `BACKUP_KEY_CHECK_RUNNER` and set the
  production values.

A missing secret, an unreachable bucket or a component that is missing or does
not decrypt fails the run; the report is in the run summary. Any repository
admin or merged workflow change can read this secret: keep branch protection
and review on `.github/workflows/`, and treat a suspected exposure as an
exposed key (rotation below). The weekly and monthly tiers are checked on demand
with `tier` = `weekly` or `monthly` and `components` = `mysql-core`.

**Manual check of the operator key (quarterly, and after every key change).**
The operator runs, on a trusted workstation, with the key copied to a tmpfs
or an encrypted volume (mode 600) and deleted afterwards:

```bash
BACKUP_S3_BUCKET=s3://... AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   bash scripts/verify-backup-key.sh --identity /dev/shm/operator-key.txt --offsite
# a run already fetched with fetch-offsite.sh: --dir ./restore [--timestamp TS]
# long tiers (ADR-0032): --tier monthly --components mysql-core
```

It exits 1 when one component of the newest complete off-site run is missing,
does not decrypt or differs from the run manifest; no plaintext reaches a
disk.

At the same check, make sure the scheduled workflows still run
([Known limits](BACKUP_DR.md#known-limits)): `gh workflow list --all` shows `backup-key-check.yml`
as active.

**Trace.** Escrow key: the history of the `Backup Key Check` workflow (run
summaries, kept as long as the Actions logs, 90 days by default); a failed
or missing weekly run is a finding. Operator key: keep the complete output
in the operations log (one ticket per quarter, "backup key check
<quarter>"), with the date and who ran it; a missing quarterly entry is a
finding. A failed check is an incident: the backups taken since the key
stopped working are readable only with the other key; rotate at once.

**Rotation and re-encryption.** On a key change (holder leaves, key exposed
or lost, yearly at the latest):

1. Generate the new key pair; give the private key to its holder and store
   it as in the table above. For the escrow key, replace the secret
   `BACKUP_ESCROW_AGE_IDENTITY` of the environment `backup-key-check` too.
2. Replace the old public key in `BACKUP_AGE_RECIPIENTS` (keep at least two
   distinct keys at every step) and redeploy: new backups use the new key.
3. Run `verify-backup-key.sh` with the new key once the next run is
   off-site (escrow key: start the `Backup Key Check` workflow by hand).
4. Older backups stay encrypted for the old key until they expire (30 days
   daily, 170 days weekly, about 10 years monthly, noncurrent versions included, ADR-0032, ADR-0033). Keep the old private
   key, in the same custody, until the last of them has expired. They are
   not re-encrypted: the off-site copies are under Object Lock (ADR-0033)
   and cannot be rewritten. For an **exposed** key, record the exposure and
   the date until which that key opens old backups.

### Kubernetes

`deploy.yml` writes the environment variable `BACKUP_AGE_RECIPIENTS` into the
`backup-encryption` ConfigMap. The off-site Secret `trading-model-backup-s3`
([Off-site storage](BACKUP_DR.md#off-site-storage-mandatory-in-kubernetes)) can
also be created by hand:

```bash
NS=trading-model-staging
kubectl -n "$NS" create secret generic trading-model-backup-s3 \
  --from-literal=BACKUP_S3_BUCKET=s3://backups/trading-model \
  --from-literal=AWS_ACCESS_KEY_ID=... --from-literal=AWS_SECRET_ACCESS_KEY=... \
  --from-literal=AWS_REGION=us-east-1 \
  --from-literal=S3_ENDPOINT=https://minio.example.net --from-literal=S3_PROVIDER=Minio
```

## Why not database-native encryption

MySQL's `component_keyring_file` protects nothing unless the keyring sits on
another volume than the data.
