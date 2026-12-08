# Release

A release is a git tag `vX.Y.Z` pushed to `origin`. The tag triggers the **Release** workflow (`.github/workflows/release.yml`, `on: push: tags: v*`). The workflow has no manual trigger and publishes only container images.

## 1. Cut the tag (`scripts/release.mjs`)

`release:publish` runs from `development` and writes the version commit on a new branch `release/vX.Y.Z`, so `main` gets no commit of its own: `git pull --ff-only origin` first. Then open the PR `release/vX.Y.Z` → `main`, merge `release/vX.Y.Z` into `development` with a merge commit (no back-merge of content), and tag the merged `main` with `release:tag`. `release:publish` commits with `git add -A`: the whole working tree enters the release commit, so start clean.

| Command | Effect |
| ------- | ------ |
| `bun run release --dry-run` | Show the bump and the release notes, write nothing |
| `bun run release` | Read the gitmoji commits since the last tag, bump the root version, set every `services/*/package.json` to it (the root version is the tag and the image tag; services have no version of their own) and bump the touched `packages/*` versions, print the release notes (gitmoji commits grouped by package and type: the GitHub release body; there is no `CHANGELOG.md` since #3172). Does not commit, tag or push |
| `node scripts/release.mjs --notes vX.Y.Z` | Print the styled notes of an existing tag (previous stable tag → tag, so also for a prerelease): gitmoji sections, hash links, one section per package `old → new`, refactor / test / chore / ci / style folded in `<details>`, `N fichiers, +A / −D` per touched folder, compare link. Writes nothing. The `notes` job of `release.yml` publishes it as the GitHub release (`--prerelease` for `-<id>.N`, `--latest` as for `:latest`; `gh release edit` on a re-run) |
| `bun run release:publish` | Same, then commit `:rocket:(release): vX.Y.Z` on `release/vX.Y.Z` and push that branch (no tag). Refuses to run off `development` |
| `bun run release:tag` | On `main`, after the PR is merged: create the annotated tag `v<root version>` on the version commit of `release/vX.Y.Z` (found in `main`), push it (the Release workflow starts). Refuses off `main`, when `HEAD` is not `origin/main`, or if the PR was squashed (no version commit in `main`) |
| `bun scripts/release.mjs --prepare` | Merges `origin/main` (else `main`) into the current branch first, so the last tag and `main`'s versions are its base and the PR to `main` has no conflict (no back-merge of `main` into `development`): a conflict on `CHANGELOG.md` (still on `main` until the next release) deletes it, on a `package.json` keeps `development`'s content or deletion with `main`'s version, any other one stops (exit 1). Then same as `release`, then only `git add -A` + commit `:rocket:(release): vX.Y.Z`: no tag or push. Refuses to run off a `release/*` branch or on a dirty tree, and with `--publish`, `--version` or `--dry-run`. Last output line: `version=vX.Y.Z`. For the flow `release/vX.Y.Z` from `development` → PR to `main` → `release:tag`. That PR must be merged with a merge commit, never squashed: a squash leaves `development`'s history out of `main`, so the next `--prepare` hits a conflict on any file changed in both cycles |
| `--bump major\|minor\|patch`, `--version X.Y.Z` | Force the bump (`bun run release --bump minor`; `--version` edits the root and the services `package.json`) |
| `--prerelease <id>` (alone, or also with `--dry-run`, `--publish` or `--prepare`) | Release `X.Y.Z-<id>.N` instead of `X.Y.Z`: commit `:rocket:(release): vX.Y.Z-<id>.N`, tag `vX.Y.Z-<id>.N`. `N` is 1 + the highest tag `vX.Y.Z-<id>.N`; the script runs `git fetch --tags` first (its failure is ignored, so without a reachable remote only local tags count). Cannot be combined with `--version`. An option value that is missing or starts with `-` (`--prerelease --dry-run`) exits 1 before anything is written |

Automatic bump: a breaking commit (`:boom:`, `!:`) is major, a feature commit (`:sparkles:`, `:tada:`, `:label:`) is minor, anything else is patch.

Prerelease tags never serve as a base. `X.Y.Z` is computed from the last **stable** tag (`git describe --exclude '*-*'`) and the commits since it, the release commits of earlier prereleases excluded; each touched `packages/*` is bumped from its version at that tag. So `v3.0.0` + a feature gives `3.1.0-rc.1`, then `3.1.0-rc.2`, then the stable `3.1.0`, and a library goes `1.0.0 → 1.1.0` once, not once per prerelease. An unknown option stops the script (exit 1) before anything is written. `bun run release:test` (CI `lint` job) runs these cases on a throwaway git repository.

`--publish` and `--tag` stop with exit 1, the failing command and its stderr when `git switch`, `add`, `commit`, `tag` or `push` fails; `--tag` checks with `git ls-remote --tags origin vX.Y.Z` that the tag reached `origin` before printing "published".

## 2. Workflow "Release"

1. `version`: the tag must match `vX.Y.Z` or `vX.Y.Z-prerelease`, else the run fails. Image tag is `X.Y.Z` (no `v`). `latest` is set only for a stable tag that is the highest stable `v*` tag on `origin`: a prerelease or a backport patch never takes it.
2. Before the tag, workflow `release-candidate.yml` (release PR to `main`, or manual) builds the 10 images, scans them (Trivy by digest) and pushes them under `:scan-<run id>`, then (job `publish`, only if every scan passed) as `:tree-<git tree>`, unsigned. Owner action: make `release-candidate / publish` a required check of the `main` ruleset, otherwise a red candidate can still be merged and tagged. Each scan job records the digest it scanned (artifact `digest-<image>`, after a green Trivy). `version` takes the newest run whose head has the tag's tree (`git rev-parse vX.Y.Z^{tree}`) and reads those digests; no run, a newest run not green, or a missing digest fails it before the approval. The CI is not replayed at the tag.
3. After the `release` approval, `sign` promotes each recorded digest (never a tag read later) to `:X.Y.Z` (+ `:latest`) and signs it to `IMAGE_REGISTRY` (repository variable, default `ghcr.io/<owner>`).
4. `verify-images`: reads `env.IMAGES` from `deploy.yml` and resolves each `<registry>/<image>:X.Y.Z` with `docker buildx imagetools inspect`, the same loop as the deploy step "Resolve image digests". It fails with the list of missing images.

A green run therefore means `deploy.yml` can resolve **and** verify every image of this tag. `tests/k8s/check-overlays.mjs` (CI) fails earlier when an `IMAGES` entry is not built by this workflow, or when the `sign` matrix differs from `IMAGES`.

## 3. Deploy

Deployment is separate: the manual `deploy.yml` (`workflow_dispatch`) takes an image tag (`1.2.3` or `v1.2.3`), resolves it to digests and applies by digest. See [DEPLOY.md](../deployment/DEPLOY.md). The cluster must be able to pull the images: GHCR packages public, or pull credentials on the nodes ([CI/CD](../ci-cd/README.md#docker-image-tags)); a package exists only after the first push of its image.

A release that adds or changes a ClusterRole, a ClusterRoleBinding or the Role `deploy-app` needs an admin step before its deployment, in each environment (the deploy identities may only read them, ADR-0041): from a checkout of the release, run `bash scripts/deploy-identity.sh cluster --namespace <namespace> --environment <overlay>` and `bash scripts/deploy-identity.sh app --namespace <namespace> | base64 -w0 | gh secret set KUBECONFIG_<ENV>_APP --env <env>` (staging-local: `bash deploy/staging-local/bootstrap.sh identities` does both). Otherwise `check-app-rbac.sh` or `check-cluster-rbac.sh` stops the deployment before any apply.

## Compatibility with the previous release (ADR-0061)

CI fails a PR that breaks the public OpenAPI (`oasdiff breaking`) or a bus message schema against the last stable tag. Locally: `bun run contracts:write` after changing a message schema, then `bun run contracts:compat`. Allowed: optional fields and routes added, enum values added to the public API. A forbidden change is split over two releases (an enum value added to a bus message: N accepts it without emitting it and declares the exception, N+1 emits it); an intentional break is declared in `docs/services/events/breaking-exceptions.json` (messages, the exact line printed) or `docs/services/openapi/oasdiff-ignore.txt` (OpenAPI), reviewed in the PR.
