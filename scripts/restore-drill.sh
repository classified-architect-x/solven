#!/usr/bin/env bash
# Proves that a backup can be restored: backs up the development database,
# restores it into a throw-away database, compares row counts, checks the audit
# chains and the API role's restrictions, then removes everything it made.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
set -a; . "$ROOT/.env"; set +a
BIN="${SOLVEN_PG_BINDIR:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
NAME="solven_restore_drill_$$"
WORK="$(mktemp -d)"
with_db() { sed -E "s#/[^/?]+(\?.*)?\$#/$2\1#" <<<"$1"; }
ADMIN="$(with_db "$TEST_ADMIN_DATABASE_URL" postgres)"
RESTORED_OWNER="$(with_db "$MIGRATION_DATABASE_URL" "$NAME")"
RESTORED_APP="$(with_db "$DATABASE_URL" "$NAME")"
cleanup() { "$BIN/psql" -Xq "$ADMIN" -c "drop database if exists $NAME with (force)" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

# One "table|rows" line per table. Any error stops the drill.
counts() {
  local tables table
  tables="$("$BIN/psql" -XAtq -v ON_ERROR_STOP=1 "$1" -c "select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname")"
  for table in $tables; do
    "$BIN/psql" -XAtq -v ON_ERROR_STOP=1 "$1" -c "select '$table', count(*) from \"$table\""
  done
}

started=$(date +%s)
umask 077
"$BIN/pg_dump" --format=custom --file="$WORK/solven.dump" "$MIGRATION_DATABASE_URL"
echo "backup:   $(stat -c %s "$WORK/solven.dump") bytes"

"$BIN/psql" -Xq -v ON_ERROR_STOP=1 "$ADMIN" -c "create database $NAME owner solven_owner" -c "revoke all on database $NAME from public" -c "grant connect on database $NAME to solven_app"
"$BIN/pg_restore" --exit-on-error --single-transaction --dbname="$RESTORED_OWNER" "$WORK/solven.dump"
echo "restore:  done in $(( $(date +%s) - started )) s including the backup"

counts "$MIGRATION_DATABASE_URL" >"$WORK/before"
counts "$RESTORED_OWNER" >"$WORK/after"
[ -s "$WORK/before" ] || { echo "rows:     nothing was counted"; exit 1; }
diff "$WORK/before" "$WORK/after" || { echo "rows:     the restored database differs"; exit 1; }
echo "rows:     $(awk -F'|' '{ n += $2 } END { print n }' "$WORK/after") rows match across $(wc -l <"$WORK/after") tables"

broken="$("$BIN/psql" -XAtq "$RESTORED_OWNER" -c "select count(*) from (select distinct chain from audit_events) c cross join lateral audit_chain_first_break(c.chain)")"
[ "$broken" = 0 ] && echo "audit:    every chain intact" || { echo "audit:    $broken broken chain(s)"; exit 1; }

if "$BIN/psql" -Xq "$RESTORED_APP" -c "update platform_controls set global_freeze = false" >/dev/null 2>&1; then echo "roles:    API role has too much access"; exit 1; fi
visible="$("$BIN/psql" -XAtq "$RESTORED_APP" -c "select count(*) from organisations")"
[ "$visible" = 0 ] && echo "roles:    API role is still restricted" || { echo "roles:    row-level security was lost"; exit 1; }
echo "PASSED"
