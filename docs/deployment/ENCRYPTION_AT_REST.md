# Encryption at Rest

The platform runs on self-hosted machines (VPS, home PCs) with community
editions only: no MySQL Enterprise TDE, no MongoDB Enterprise. Data at rest is
protected at two levels:

| Layer | Covers | Tooling |
| --- | --- | --- |
| **Data disk** (LUKS2 + Clevis/Tang) | Everything a host stores: MySQL, MongoDB, Redis, Loki, Prometheus, SPIRE keys and datastore, K8s Secrets (k3s datastore), the in-cluster backup volume | `deploy/host/` |
| **Backups** (age) | Every dump, from the moment it is written: in the cluster and off-site | `scripts/backup-lib.sh`, image `backup-tools` |

## Threat model

| Threat | Protected |
| --- | --- |
| Disk or machine stolen, disk resold or recycled | Yes |
| Hosting provider reading a disk image or a snapshot | Yes (the key is never on the disk) |
| Backup bucket leaked or provider compromised | Yes (age: only the private key, kept off the cluster, decrypts) |
| Attacker with root on a running host | **No**: the volume is open, as with any at-rest encryption |
| Memory dump of a running VPS by the provider | **No**: a provider controlling the hypervisor can read RAM |

## 1. Data disks: LUKS2 + Clevis/Tang

Each data host keeps the stack's data on a dedicated LUKS2 disk (AES-XTS 512,
argon2id). **Clevis** unlocks it at boot, with no passphrase typed, from a
**Tang** server (stateless HTTP service, no client secret: a disk taken out of
the network stays sealed) and/or the host's **TPM2** chip (the disk unlocks
only in that machine). Tang runs on another machine: the cheapest VPS, a
Raspberry Pi or a home PC.

Rules:

- **Never put Tang on the host it unlocks**: whoever takes that disk would also
  hold the key.
- Two Tang servers on two different machines (`--tang` twice, threshold 1)
  avoid losing every reboot to one Tang outage.
- With `--tpm2 --tang URL --threshold 2`, a home PC unlocks only when it is
  both the same machine and on the expected network.
- Expose Tang only to the data hosts (firewall or WireGuard): it is not a
  secret store, but there is no reason to publish it.

### Install a Tang server

On the Tang machine (Debian, Ubuntu, Raspberry Pi OS):

```bash
sudo deploy/host/tang-server.sh --port 7500
# Tang listens on :7500
# thumbprint: QVXB2tF7DqHC4DgeQG1Cwd9O8fcD5OtU9JhGzQ3SJKo
```

Note the thumbprint: data hosts pin it so they never trust another key.

### Encrypt a data host's disk

On each data host, with a **dedicated empty disk** (an extra VPS block volume,
a second SSD). `--device` is erased:

```bash
sudo apt-get install cryptsetup clevis clevis-luks clevis-systemd clevis-tpm2 curl jose rsync lsof

# k3s: PVs (local-path), the datastore with the Secrets, images
sudo deploy/host/encrypt-data-disk.sh --device /dev/sdb --mount /var/lib/rancher \
  --tang 'http://10.8.0.1:7500#QVXB2tF7DqHC4DgeQG1Cwd9O8fcD5OtU9JhGzQ3SJKo' \
  --tang 'http://10.8.0.2:7500#<thumbprint 2>' \
  --service k3s --migrate --wipe

# compose: named volumes
sudo deploy/host/encrypt-data-disk.sh --device /dev/sdb --mount /var/lib/docker \
  --tang 'http://10.8.0.1:7500#<thumbprint>' --service docker --migrate --wipe
```

The script checks everything before it erases the disk, writes a random
**recovery passphrase** to `/root/luks-recovery-tmdata.key`, proves the
Clevis-only unlock, and sets `crypttab`, `fstab` (`nofail`: a failed unlock
keeps SSH reachable) and `RequiresMountsFor=` on each `--service`. With
`--migrate` (take a fresh backup first) it stops the services, copies the data
and keeps the original as `<mount>.pre-encryption-<date>`.

Afterwards:

- **Move the recovery passphrase off the machine** (password manager, paper)
  and delete it from `/root`. It is the only way in if every Tang server is
  lost.
- Delete `<mount>.pre-encryption-<date>` once the services run: that copy is
  **in clear**. On an SSD, the blocks it freed may survive deletion: when the
  previous data was sensitive, prefer a fresh install with the encrypted disk
  from the start.
- Disable swap, or put it on the encrypted disk (`swapoff -a`, remove it from
  `/etc/fstab`): k3s/kubelet expects no swap anyway.
- For k3s, also enable Secrets encryption in its datastore:
  `--secrets-encryption` at install (free, built into k3s).

### Check

```bash
sudo deploy/host/check-encryption.sh            # /var/lib/rancher, /var/lib/docker
OK        /var/lib/rancher on /dev/mapper/tmdata
          clevis 1: sss '{"t":1,"pins":{"tang":[{"url":"http://10.8.0.1:7500"}]}}'
```

Exit status 1 when a data directory or the swap is in clear: usable as a
periodic check.

### Operations

| Task | Command |
| --- | --- |
| Rotate Tang keys (yearly) | on Tang: `/usr/libexec/tangd-rotate-keys -d /var/lib/tang`; on each host: `clevis luks regen -d /dev/sdb -s 1`; then remove the old keys (renamed `.*.jwk`) from Tang |
| Add a Tang server | `clevis luks bind -d /dev/sdb sss '<new policy>'`, then `clevis luks unbind -d /dev/sdb -s <old slot>` |
| Unlock by hand (every Tang down) | `cryptsetup open /dev/sdb tmdata` with the recovery passphrase, `mount /var/lib/rancher`, start the services |
| Inspect bindings | `clevis luks list -d /dev/sdb` |

Reboot once after the setup and check that the services start: the boot
integration is the only part not tested on a loop device. On a k3s cluster of
3+ nodes, Longhorn's encrypted StorageClass is an alternative (LUKS per volume,
replication, about 0.5–1 vCPU and 1–2 GB RAM per node).

## 2. Backups: age

Every backup file is piped through [age](https://age-encryption.org) while it
is written (`scripts/backup-lib.sh`): no plaintext dump reaches a disk, in the
cluster or off-site. Files get the `.age` suffix. Only **public** keys are
configured; private keys never enter the cluster.

### Keys

```bash
age-keygen -o operator-key.txt   # private key: operator's password manager
age-keygen -o escrow-key.txt     # private key: offline, in the safe (see Key custody)
# Public keys: age1...           # both go to BACKUP_AGE_RECIPIENTS
```

Any one private key of `BACKUP_AGE_RECIPIENTS` (space or newline separated)
decrypts every file. Production needs **at least two distinct recipients**
(issue #327), enforced twice: the backup job writes nothing below
`BACKUP_MIN_RECIPIENTS` (alert `BackupUnencrypted`), and
`scripts/backup-recipients-check.sh` fails the production deploy before any
change (staging only warns). Only decrypting a real backup proves a private
key still works ([Key custody](#key-custody)).

### Key custody

Two key pairs, two holders (ADR-0034). No private key ever enters the
cluster or the repository. The escrow key has one copy in a GitHub secret,
for the weekly automated check only.

| Key | Holder | Where the private key lives | Used for |
| --- | --- | --- | --- |
| Operator | the on-call operator (Platform team) | the team password manager, entry `trading-model backup age operator` | day-to-day restores, the drills; quarterly manual check |
| Escrow | the project owner (and one named deputy) | offline: printed in a sealed envelope in the safe, plus an encrypted USB copy stored in another place (the reference copies); a copy in the secret `BACKUP_ESCROW_AGE_IDENTITY` of the GitHub environment `backup-key-check` | the restore after the loss of the operator key; the weekly automated check |

Both public keys are in the GitHub environment variable
`BACKUP_AGE_RECIPIENTS` of production.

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
  MinIO of the local kind staging, reachable only from its self-hosted runner:
  repository variable `BACKUP_KEY_CHECK_RUNNER` = its label (`trading-staging`),
  MinIO user `staging-keycheck` (policy `backup-key-check`: list and get on
  `trading-staging-backup`), variables of the environment `staging`. The job then
  runs the script on the runner (age and rclone, no Docker) after the fork pull
  request approval check ([STAGING_LOCAL.md](STAGING_LOCAL.md#runner-isolation)).
  For production, delete `BACKUP_KEY_CHECK_RUNNER` and set the production values.

A missing secret, an unreachable bucket or a component that is missing or does
not decrypt fails the run; the report is in the run summary. Any repository
admin or merged workflow change can read this secret: keep branch protection
and review on `.github/workflows/`, and treat a suspected exposure as an
exposed key (rotation below). The weekly and monthly tiers are checked on demand
with `tier` = `weekly` or `monthly` and `components` = `mongodb-audit,mysql-core`.

**Manual check of the operator key (quarterly, and after every key change).**
The operator runs, on a trusted workstation, with the key copied to a tmpfs
or an encrypted volume (mode 600) and deleted afterwards:

```bash
BACKUP_S3_BUCKET=s3://... AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   bash scripts/verify-backup-key.sh --identity /dev/shm/operator-key.txt --offsite
# a run already fetched with fetch-offsite.sh: --dir ./restore [--timestamp TS]
# long tiers (ADR-0032): --tier monthly --components mongodb-audit,mysql-core
```

It exits 1 when one component of the newest complete off-site run is missing,
does not decrypt or differs from the run manifest; no plaintext reaches a
disk. After a change of the escrow key, start the workflow by hand once the
next run is off-site.

At the same check, make sure the scheduled workflows still run: GitHub
disables the `schedule` trigger of a public repository after 60 days without
activity, with no failed run to notice (`BACKUP_DR.md`, Known Limits).
`gh workflow list --all` shows `backup-key-check.yml` and
`sealed-secrets-key-backup.yml` as active, and the newest
`sealed-secrets-key_<TIMESTAMP>.yaml.age` of `<bucket>/sealed-secrets-key/`
is less than two days old (`rclone lsf`, or the summary of the last run).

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
4. Older backups stay encrypted for the old key until they expire (31 days
   daily, 85 days weekly, 5 years monthly, ADR-0032). Keep the old private
   key, in the same custody, until the last of them has expired. They are
   not re-encrypted: the off-site copies are under Object Lock (ADR-0033)
   and cannot be rewritten. For an **exposed** key, record the exposure and
   the date until which that key opens old backups.

### Kubernetes

Set the GitHub environment variable `BACKUP_AGE_RECIPIENTS` (Settings →
Environments → staging/production → Variables): `deploy.yml` writes it into the
`backup-encryption` ConfigMap, and refuses a production deploy with neither
(issue #331).

The off-site copy is mandatory: secret `trading-model-backup-s3`, written by
`deploy.yml` from the GitHub environment
([Off-site storage](BACKUP_DR.md#off-site-storage-mandatory-in-kubernetes),
[tiers](BACKUP_DR.md#off-site-tiers)) or created by hand:

```bash
kubectl -n trading-model create secret generic trading-model-backup-s3 \
  --from-literal=BACKUP_S3_BUCKET=s3://backups/trading-model \
  --from-literal=AWS_ACCESS_KEY_ID=... --from-literal=AWS_SECRET_ACCESS_KEY=... \
  --from-literal=AWS_REGION=us-east-1 \
  --from-literal=S3_ENDPOINT=https://minio.example.net --from-literal=S3_PROVIDER=Minio
```

### Restore and monitoring

[Restore Procedures](BACKUP_DR.md#restore-procedures),
[Run manifest](BACKUP_DR.md#run-manifest), alerts:
[Monitoring](BACKUP_DR.md#monitoring).

## Why not database-native encryption

MySQL's `component_keyring_file` protects nothing unless the keyring sits on
another volume than the data, and MongoDB Community has no encryption at rest.
If compliance asks for database-level encryption, Percona Server for MongoDB
adds it (a new key Secret to create then). The disk and backup layers cover the
threats above without changing database editions.
