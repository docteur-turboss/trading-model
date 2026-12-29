#!/bin/sh
# Creates the least-privilege MySQL user of audit-logger and limits the scraper's to its own tables
# (compose only; K8s: db-migrate-user).
set -eu
# The password goes into a SQL string literal: refuse characters that would need escaping.
case "$AUDIT_PASSWORD" in
  ""|*[!A-Za-z0-9_.@%+=-]*) echo "MYSQL_AUDIT_PASSWORD must be non-empty and match [A-Za-z0-9_.@%+=-]" >&2; exit 1 ;;
esac
export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
{
  echo "CREATE USER IF NOT EXISTS 'audit-logger'@'%' IDENTIFIED BY '${AUDIT_PASSWORD}';"
  echo "ALTER USER 'audit-logger'@'%' IDENTIFIED BY '${AUDIT_PASSWORD}';"
  sed "s/'scraper'/'${MYSQL_USER}'/" /audit-grants.sql
} | mysql -h mysql -u root
echo "audit-logger and ${MYSQL_USER} users ready"
