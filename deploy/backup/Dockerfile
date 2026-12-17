# Backup tooling for the db-backup and db-backup-incremental CronJobs
# (scripts/backup-k8s.sh, scripts/backup-incremental-k8s.sh) and for restores
# (scripts/restore-k8s.sh), released as ghcr.io/trading-model/backup-tools:
#   kubectl      dumps through `kubectl exec` into the database pods
#   age          encrypts every dump before it is written (BACKUP_AGE_RECIPIENTS)
#   rclone       off-site copy to any S3-compatible store (AWS, MinIO on another
#                VPS, Backblaze B2, Scaleway, OVH...)
#   mysqlbinlog  turns archived binlogs back into SQL for a point-in-time
#                restore (restore-k8s.sh --until, ADR-0031)
# kubectl is built from the published k8s.io/kubectl module (distribution
# packages lag several Kubernetes minors behind), with the main of
# k8s.io/kubernetes cmd/kubectl. Not the dl.k8s.io binary: a release ships the
# Go and golang.org/x/net of its branch, often behind fixed HIGH CVEs that the
# release Trivy gate refuses (v3.10.0: v1.37.4 on Go 1.26.11, x/net v0.62.0).
# Modules come from proxy.golang.org, checked against sum.golang.org.
# Dependabot follows the golang image, not the ARGs: bump them by hand.
#
# Oracle Linux, not alpine: mysqlbinlog is in neither the mysql image (server
# minimal) nor alpine (MariaDB's client cannot read MySQL 8.4 binlogs). It
# comes from the official MySQL repository, at the version of the server
# (deploy/k8s/infra/mysql.yaml), checked with the key the mysql image ships.
# The repository drops a release it replaces (8.4.13 by its hotfix 8.4.13.1).
# age and rclone come from Oracle's EPEL mirror.
# `microdnf upgrade` pulls the OS security fixes published after the base
# digest: the release Trivy gate refuses fixed HIGH CVEs (v3.1.0-rc.3 failed on
# curl and util-linux).
FROM golang:1.27.5-alpine@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d AS kubectl
ARG KUBECTL_VERSION=v1.37.4
ARG X_NET_VERSION=v0.64.0
WORKDIR /src
# Not a heredoc: chain-cli.db.spec.ts builds this image without BuildKit.
RUN printf '%s\n' \
		'package main' \
		'import (' \
		'	"os"' \
		'	"k8s.io/component-base/cli"' \
		'	"k8s.io/component-base/logs"' \
		'	"k8s.io/kubectl/pkg/cmd"' \
		'	"k8s.io/kubectl/pkg/cmd/util"' \
		'	_ "k8s.io/client-go/plugin/pkg/client/auth"' \
		')' \
		'func main() {' \
		'	logs.GlogSetter(cmd.GetLogVerbosity(os.Args))' \
		'	command := cmd.NewDefaultKubectlCommand()' \
		'	if err := cli.RunNoErrOutput(command); err != nil {' \
		'		util.CheckErr(err)' \
		'	}' \
		'}' \
		>main.go
RUN module="v0.${KUBECTL_VERSION#v1.}" \
	&& go mod init kubectl \
	&& go get "k8s.io/kubectl@${module}" "k8s.io/component-base@${module}" "k8s.io/client-go@${module}" \
		"golang.org/x/net@${X_NET_VERSION}" \
	&& go mod tidy \
	&& CGO_ENABLED=0 go build -trimpath -o /kubectl -ldflags "-s -w \
		-X k8s.io/component-base/version.gitVersion=${KUBECTL_VERSION} \
		-X k8s.io/client-go/pkg/version.gitVersion=${KUBECTL_VERSION}" . \
	&& go version -m /kubectl | grep -E 'k8s.io/kubectl|golang.org/x/net'

FROM mysql:8.4.13@sha256:32e5836cf9530d670b55a27114f647c7d6bca27efacb87b47f83b41e7362c378 AS mysql

FROM oraclelinux:10-slim@sha256:cf9cb4c2dbd6da0503ecb04dc9a6cb2f3830da47bd9d35a7884970f23095e3f9
COPY --from=mysql /etc/pki/rpm-gpg/RPM-GPG-KEY-mysql /etc/pki/rpm-gpg/RPM-GPG-KEY-mysql
RUN printf '%s\n' '[mysql-8.4-community]' 'name=MySQL 8.4 Community' \
		'baseurl=https://repo.mysql.com/yum/mysql-8.4-community/el/10/$basearch/' \
		'enabled=1' 'gpgcheck=1' 'gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-mysql' 'module_hotfixes=true' \
		>/etc/yum.repos.d/mysql-community.repo \
	&& microdnf -y upgrade \
	&& microdnf -y install oracle-epel-release-el10 \
	&& microdnf --setopt=install_weak_deps=0 -y install \
		mysql-community-client-8.4.13.1 age rclone \
		bash coreutils-single findutils gawk grep gzip sed tar diffutils \
	&& microdnf clean all \
	&& mysqlbinlog --version && age --version && rclone version >/dev/null
COPY --from=kubectl /kubectl /usr/local/bin/kubectl
RUN kubectl version --client
USER 1001
WORKDIR /tmp
