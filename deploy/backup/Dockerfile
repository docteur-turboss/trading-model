# Backup tooling for the db-backup and db-backup-incremental CronJobs
# (scripts/backup-k8s.sh, scripts/backup-incremental-k8s.sh) and for restores
# (scripts/restore-k8s.sh), released as ghcr.io/trading-model/backup-tools:
#   kubectl      dumps through `kubectl exec` into the database pods
#   age          encrypts every dump before it is written (BACKUP_AGE_RECIPIENTS)
#   rclone       off-site copy to any S3-compatible store (AWS, MinIO on another
#                VPS, Backblaze B2, Scaleway, OVH...)
#   mysqlbinlog  turns archived binlogs back into SQL for a point-in-time
#                restore (restore-k8s.sh --until, ADR-0031)
# kubectl is the official client release from dl.k8s.io (distribution packages
# lag several Kubernetes minors behind), version and hash pinned below.
# Dependabot does not follow an ARG: bump KUBECTL_VERSION by hand, with the
# sha512 of kubernetes-client-linux-amd64.tar.gz from the "Client Binaries"
# table of the Kubernetes CHANGELOG (CHANGELOG/CHANGELOG-<minor>.md).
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
FROM mysql:8.4.13@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5 AS mysql

FROM oraclelinux:10-slim@sha256:5edf16c62270a7fa3012481efbef1921ba7159dc2441b99ed19eb6c0a88171cf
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
ARG KUBECTL_VERSION=v1.37.4
ARG KUBECTL_SHA512=e6366e529cdb10d41f89edd1745ecb0cd0c05ccbb8c4b37ddc192d51c5faf1e0f0b27cf7a6fe868b53c2e6b0fca86a714c233d604b2b2852bfcdacca0a60b32f
RUN curl -fsSLo /tmp/kubectl.tar.gz --retry 5 --retry-all-errors \
		"https://dl.k8s.io/${KUBECTL_VERSION}/kubernetes-client-linux-amd64.tar.gz" \
	&& echo "${KUBECTL_SHA512}  /tmp/kubectl.tar.gz" | sha512sum -c - \
	&& tar -xzf /tmp/kubectl.tar.gz -C /usr/local/bin --strip-components=3 kubernetes/client/bin/kubectl \
	&& rm /tmp/kubectl.tar.gz \
	&& kubectl version --client
USER 1001
WORKDIR /tmp
