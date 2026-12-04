#!/usr/bin/env bash
# Nightly PostgreSQL backup with retention. Cron example (as the postgres/playerhaat user):
#   15 2 * * *  /srv/playerhaat/server/deploy/backup-db.sh >> /var/log/playerhaat-backup.log 2>&1
#
#   DATABASE_URL=postgresql://user:pass@localhost:5432/playerhaat BACKUP_DIR=/var/backups/playerhaat KEEP_DAYS=14 ./backup-db.sh
# Restore:  pg_restore --clean --if-exists --no-owner -d playerhaat /var/backups/playerhaat/playerhaat-YYYY-MM-DD_HHMM.dump
# Copy the dumps OFF the server too (rclone/rsync to another provider) — a backup on the same disk isn't one.
set -euo pipefail

: "${BACKUP_DATABASE_URL:=${DIRECT_URL:-${DATABASE_URL:-}}}"
: "${BACKUP_DATABASE_URL:?set BACKUP_DATABASE_URL, DIRECT_URL, or DATABASE_URL}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/playerhaat}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date +%Y-%m-%d_%H%M)"
OUT="$BACKUP_DIR/playerhaat-$STAMP.dump"

umask 077
mkdir -p "$BACKUP_DIR"
# Keep libpq TLS options and pass the connection URI through the environment.
BACKUP_DATABASE_URL="$BACKUP_DATABASE_URL" BACKUP_OUTPUT="$OUT.partial" node <<'NODE'
const { spawnSync } = require("node:child_process");
const { BACKUP_DATABASE_URL, BACKUP_OUTPUT, ...env } = process.env;
const url = new URL(BACKUP_DATABASE_URL);
if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("Expected a PostgreSQL connection URL");

for (const [key, value] of Object.entries({
  PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
  PGPORT: url.port,
  PGDATABASE: url.pathname.slice(1),
  PGUSER: url.username,
  PGPASSWORD: url.password,
})) {
  if (value) env[key] = decodeURIComponent(value);
}
for (const [option, key] of Object.entries({
  sslmode: "PGSSLMODE", sslcert: "PGSSLCERT", sslkey: "PGSSLKEY", sslrootcert: "PGSSLROOTCERT",
  sslcrl: "PGSSLCRL", channel_binding: "PGCHANNELBINDING", connect_timeout: "PGCONNECT_TIMEOUT",
  host: "PGHOST", hostaddr: "PGHOSTADDR", target_session_attrs: "PGTARGETSESSIONATTRS",
})) {
  const value = url.searchParams.get(option);
  if (value !== null) env[key] = value;
}
const result = spawnSync("pg_dump", ["--format=custom", "--no-owner", "--file", BACKUP_OUTPUT], { env, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
NODE
pg_restore --list "$OUT.partial" > /dev/null
mv "$OUT.partial" "$OUT"
find "$BACKUP_DIR" -name 'playerhaat-*.dump' -mtime +"$KEEP_DAYS" -delete
echo "$(date +%Y-%m-%dT%H:%M:%S%z) backup ok: $OUT ($(du -h "$OUT" | cut -f1))"
