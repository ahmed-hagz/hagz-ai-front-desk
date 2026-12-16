#!/usr/bin/env bash
# Hagz — backup. Copies the database with SQLite's online backup, then the WhatsApp session
# and .env, into one timestamped set. Safe to run while the services are up.
#
#   ./scripts/backup.sh                     # uses HAGZ_DIR/.env and /var/backups/hagz
#   BACKUP_DIR=/mnt/usb/hagz ./scripts/backup.sh
#
# Cron does NOT read .env, which is why this script sources it itself. Every check below
# exists because a silent empty backup is worse than a failed one: it is only discovered on
# the day someone restores it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HAGZ_DIR="${HAGZ_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/hagz}"

fail() { echo "FATAL: $*" >&2; exit 1; }

command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 is not installed (Debian/Ubuntu: apt install sqlite3)"
command -v tar >/dev/null 2>&1 || fail "tar is not installed"
[ -f "$HAGZ_DIR/.env" ] || fail "no .env at $HAGZ_DIR/.env"

# shellcheck source=scripts/env-check.sh
. "$SCRIPT_DIR/env-check.sh"
hagz_load_env "$HAGZ_DIR"

[ -n "${DB_PATH:-}" ] || fail "DB_PATH is empty in $HAGZ_DIR/.env — set it to the absolute path of the shared database (an empty value opens a throwaway temporary database)"
case "$DB_PATH" in
  /*) ;;
  *) fail "DB_PATH must be an absolute path, got: $DB_PATH" ;;
esac
[ -f "$DB_PATH" ] || fail "no database at $DB_PATH — check DB_PATH in $HAGZ_DIR/.env"

# sqlite3's .backup takes its target as a dot-command argument, not a shell argument: the path
# is quoted inside the command, and a line break or a double quote cannot be expressed there.
# Refuse those instead of writing a backup somewhere nobody expects.
case "$BACKUP_DIR" in
  *$'\n'* | *$'\r'*) fail "BACKUP_DIR contains a line break, which sqlite3 cannot use as a backup target: $BACKUP_DIR" ;;
  *'"'*) fail "BACKUP_DIR contains a double quote, which sqlite3 .backup cannot use as a target: $BACKUP_DIR" ;;
esac

STAMP="$(date +%F-%H%M%S)"
mkdir -p "$BACKUP_DIR" || fail "cannot create $BACKUP_DIR"
DB_OUT="$BACKUP_DIR/hagz-$STAMP.db"

# SQLite's own online backup: consistent while the services hold the file open in WAL mode.
# The target is a dot-command argument, so it is passed in double quotes — that is the form
# that survives a single quote in the path (BACKUP_DIR=/mnt/o'brien/hagz); single quotes there
# end the argument early and the command fails with a usage error. Backslashes are escaped.
DB_OUT_SQL="${DB_OUT//\\/\\\\}"
sqlite3 "$DB_PATH" ".backup \"$DB_OUT_SQL\"" || fail "sqlite3 .backup failed"

INTEGRITY="$(sqlite3 "$DB_OUT" 'PRAGMA integrity_check;')"
[ "$INTEGRITY" = "ok" ] || fail "the backup failed its integrity check: $INTEGRITY"

SIZE="$(wc -c < "$DB_OUT" | tr -d ' ')"
[ "$SIZE" -ge 8192 ] || fail "the backup is only $SIZE bytes, which is not a real database"

CLINICS="$(sqlite3 "$DB_OUT" 'SELECT COUNT(*) FROM clinic;')"
[ "$CLINICS" -ge 1 ] || fail "the backup has no clinic rows"

# The session archive keeps .env relative to HAGZ_DIR (restore puts it back there) and, when
# WA_SESSION_DIR is absolute, keeps that absolute path with tar -P. restore.sh reads the
# member names to decide where each one goes; stripping the leading slash here would make an
# absolute session dir restore into HAGZ_DIR/tmp/... instead of its real location.
SESSION_DIR="${WA_SESSION_DIR:-./data/wa-session}"
FILES=()
TAR_ABS=0
case "$SESSION_DIR" in
  /*)
    [ -d "$SESSION_DIR" ] && { FILES+=("$SESSION_DIR"); TAR_ABS=1; }
    ;;
  *)
    [ -d "$HAGZ_DIR/$SESSION_DIR" ] && FILES+=("$SESSION_DIR")
    ;;
esac
FILES+=(".env")
SESSION_OUT="$BACKUP_DIR/session-$STAMP.tgz"
TAR_FLAGS=(-c -z -f "$SESSION_OUT")
if [ "$TAR_ABS" = 1 ]; then TAR_FLAGS=(-P "${TAR_FLAGS[@]}"); fi
tar "${TAR_FLAGS[@]}" -C "$HAGZ_DIR" "${FILES[@]}" || fail "could not archive the session and .env"

# The archive must be readable, or it is not a backup.
gzip -t "$SESSION_OUT" 2>/dev/null || fail "the session archive is not readable: $SESSION_OUT"

echo "database: $DB_OUT ($SIZE bytes, integrity ok, $CLINICS clinic rows)"
echo "session + env: $SESSION_OUT"
case "$SESSION_DIR" in
  /*) echo "session dir: $SESSION_DIR (absolute — restore puts it back there)" ;;
  *) echo "session dir: $SESSION_DIR (relative to $HAGZ_DIR)" ;;
esac
echo "restore with: $HAGZ_DIR/scripts/restore.sh $DB_OUT $SESSION_OUT"

# Keep two weeks, so a full disk never stops a clinic from working.
find "$BACKUP_DIR" -maxdepth 1 -name 'hagz-*.db' -mtime +14 -print -delete 2>/dev/null || true
find "$BACKUP_DIR" -maxdepth 1 -name 'session-*.tgz' -mtime +14 -print -delete 2>/dev/null || true
