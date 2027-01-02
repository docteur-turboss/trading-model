# Deployment — Complete Guide

## Table of Contents

| Topic                                  | Description                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Docker](DOCKER.md)                    | Docker Compose, multi-stage Dockerfile, GHCR registry, TLS, ports, nginx  |
| [Deployment](DEPLOY.md)                | Kubernetes deploy (GitHub Actions) and rollback              |
| [CI/CD Pipeline](../ci-cd/README.md)| GitHub Actions: CI; `vX.Y.Z` tag publishes the `release-candidate.yml` digests |
| [Environment Variables](ENV.md)        | Exhaustive table of all variables across all services: type, default, required, description |
| [Database](DATABASE.md)                | MySQL (financial-scraper, audit-logger), volumes, migration, reset     |
| [Kubernetes](KUBERNETES.md)            | K8s manifests, Kustomize overlays (staging, staging-local), HPA, mTLS, observability stack    |
| [Local staging](STAGING_LOCAL.md)      | Environment `staging` on a local kind cluster: MinIO, self-hosted runner, overlay `staging-local` |
| [Backup & Disaster Recovery](BACKUP_DR.md) | Automated backups (MySQL), restore, DR plan, verification CI |
| [Encryption at Rest](ENCRYPTION_AT_REST.md) | age-encrypted backups and their keys |
| [MySQL TLS](MYSQL_TLS.md)              | cert-manager certificates for MySQL, client verification, rotation                         |
| [Cloudflare tunnel](CLOUDFLARE_TUNNEL.md) | tunnel to admin-interface: what to create, where each value goes                           |
| [Redis TLS](REDIS_TLS.md)              | TLS of Redis, certificates and rotation                                                    |
| [Secrets](secrets.md)                  | Application secrets: SOPS + age files per environment, rotation                            |
| [Troubleshooting](../troubleshooting/README.md) | Symptom to runbook index; local Compose and Git issues                             |
