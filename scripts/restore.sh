#!/usr/bin/env bash
# Hagz — restore. Puts a backup set back in place and checks it before anyone starts a service.
#
#   ./scripts/restore.sh /var/backups/hagz/hagz-2026-12-11-021500.db /var/backups/hagz/session-2026-12-11-021500.tgz
#   ./scripts/restore.sh /var/backups/hagz/hagz-2026-12-11-021500.db          # database only
#
# Stop the services first: this replaces the database file and the WhatsApp session.
#
# Order matters and is deliberate: every check that can fail on the inputs (database integrity,
# clinic rows, the session archive's readability and the paths inside it) runs before anything
# is written. A corrupt archive must not leave the install half restored.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HAGZ_DIR="${HAGZ_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
DB_BACKUP="${1:-}"
SESSION_BACKUP="${2:-}"

fail() { echo "FATAL: $*" >&2; exit 1; }
say() { echo "$*"; }

[ -n "$DB_BACKUP" ] || fail "usage: restore.sh <backup.db> [session.tgz]"
[ -f "$DB_BACKUP" ] || fail "no backup at $DB_BACKUP"
command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 is not installed (Debian/Ubuntu: apt install sqlite3)"
command -v tar >/dev/null 2>&1 || fail "tar is not installed"
[ -f "$HAGZ_DIR/.env" ] || fail "no .env at $HAGZ_DIR/.env"

# shellcheck source=scripts/env-check.sh
. "$SCRIPT_DIR/env-check.sh"
hagz_load_env "$HAGZ_DIR"

[ -n "${DB_PATH:-}" ] || fail "DB_PATH is empty in $HAGZ_DIR/.env"
case "$DB_PATH" in /*) ;; *) fail "DB_PATH must be an absolute path, got: $DB_PATH" ;; esac

# A mounted disk or a Docker volume usually arrives as a symlink. Writing to the link's target
# keeps the install pointed at the same place; replacing the link with a regular file silently
# moves the database back onto the root filesystem.
DB_REAL="$DB_PATH"
if [ -L "$DB_PATH" ]; then
  DB_REAL="$(readlink -f "$DB_PATH" 2>/dev/null || true)"
  [ -n "$DB_REAL" ] || fail "DB_PATH is a symlink that does not resolve: $DB_PATH"
  [ -d "$(dirname "$DB_REAL")" ] || fail "DB_PATH points at $DB_REAL, whose directory does not exist"
fi

# The services must be down: replacing a database under a running engine corrupts it.
#
# Two checks, because either one alone has a hole. The command line is matched on the entry point
# only (services/<svc>/src/main.ts, .../src/index.ts and their dist twins), so an operator's shell
# that merely mentions the path no longer looks like a running service. And a process holding the
# database file open is caught whatever its command line says — which needs fuser or lsof, and a
# minimal Debian host has neither, so their absence is a hard stop rather than a quiet downgrade
# to the weaker check (2026-12-10).
# Anchored at the start of the command line: it has to BE a node process running one of the
# entry points, not a shell whose script text happens to mention one (2026-12-10).
ENTRY_PATTERN='^([^ ]*/)?node .*services/(engine|scheduler|gateway)/(src|dist)/(main|index)\.(ts|js)'
RUNNING=""
if pgrep -f "$ENTRY_PATTERN" >/dev/null 2>&1; then
  RUNNING="$(pgrep -af "$ENTRY_PATTERN" | sed 's/^/  /')"
fi
HOLDERS=""
if command -v fuser >/dev/null 2>&1; then
  HOLDERS="$(fuser "$DB_REAL" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | sort -u || true)"
elif command -v lsof >/dev/null 2>&1; then
  HOLDERS="$(lsof -t -- "$DB_REAL" 2>/dev/null | sort -u || true)"
else
  fail "neither fuser nor lsof is installed, so this script cannot tell whether a service still holds $DB_REAL open. Install one (Debian/Ubuntu: apt install psmisc, or apt install lsof) and run it again. Nothing was changed"
fi
if [ -n "$HOLDERS" ]; then
  RUNNING="$RUNNING
  process(es) holding $DB_REAL open: $(echo "$HOLDERS" | tr '\n' ' ')"
fi
if [ -n "$RUNNING" ]; then
  fail "a Hagz service is still running:
$RUNNING
Stop engine, gateway and scheduler, then run this again."
fi

# Check the backup before touching the live file. A file that is not a SQLite database at all
# has to say so, not surface sqlite3's own error through set -e (2026-12-10).
if ! INTEGRITY="$(sqlite3 "$DB_BACKUP" 'PRAGMA integrity_check;' 2>&1)"; then
  fail "the backup at $DB_BACKUP is not a readable SQLite database ($INTEGRITY). Nothing was changed"
fi
[ "$INTEGRITY" = "ok" ] || fail "the backup failed its integrity check: $INTEGRITY. Nothing was changed"
if ! CLINICS="$(sqlite3 "$DB_BACKUP" 'SELECT COUNT(*) FROM clinic;' 2>&1)"; then
  fail "the backup at $DB_BACKUP has no readable clinic table ($CLINICS). Nothing was changed"
fi
case "$CLINICS" in
  '' | *[!0-9]*) fail "the backup at $DB_BACKUP did not report a clinic count ($CLINICS). Nothing was changed" ;;
esac
[ "$CLINICS" -ge 1 ] || fail "the backup has no clinic rows. Nothing was changed"

# Where the session is meant to live, in both spellings: backup.sh keeps a relative
# WA_SESSION_DIR relative to HAGZ_DIR and an absolute one absolute (tar -P).
SESSION_DIR="${WA_SESSION_DIR:-./data/wa-session}"
case "$SESSION_DIR" in
  /*) SESS_ABS="$SESSION_DIR"; SESS_REL="" ;;
  *) SESS_ABS="$HAGZ_DIR/${SESSION_DIR#./}"; SESS_REL="${SESSION_DIR#./}" ;;
esac

ABS_MEMBERS=()
REL_MEMBERS=()
ABS_COUNT=0
REL_COUNT=0
if [ -n "$SESSION_BACKUP" ]; then
  [ -f "$SESSION_BACKUP" ] || fail "no session archive at $SESSION_BACKUP"
  gzip -t "$SESSION_BACKUP" 2>/dev/null || fail "the session archive is corrupt or not a gzip file: $SESSION_BACKUP — nothing was changed"
  MEMBERS="$(tar tzf "$SESSION_BACKUP")" || fail "the session archive cannot be listed: $SESSION_BACKUP — nothing was changed"
  [ -n "$MEMBERS" ] || fail "the session archive is empty: $SESSION_BACKUP — nothing was changed"
  while IFS= read -r member; do
    [ -n "$member" ] || continue
    # tar records a "./data/wa-session" member as "./data/wa-session/...", so compare the path
    # without that prefix and extract with the member name exactly as stored.
    norm="$member"
    while [ "${norm#./}" != "$norm" ]; do norm="${norm#./}"; done
    # Directory members are checked but not extracted by name: GNU tar consumes a directory
    # member recursively, so a name list holding the directory and then its children fails with
    # "Not found in archive". Extracting the files creates the directories; the session
    # directory itself is created below in case it was empty.
    is_dir=0
    case "$norm" in */) is_dir=1 ;; esac
    case "$norm" in
      /*)
        case "$norm" in
          "$SESS_ABS" | "$SESS_ABS"/*) ;;
          *) fail "the archive would write $member, which is outside WA_SESSION_DIR ($SESS_ABS). Set WA_SESSION_DIR in .env to the archived path, or unpack the archive by hand. Nothing was changed" ;;
        esac
        if [ "$is_dir" = 0 ]; then
          ABS_MEMBERS+=("$member")
          ABS_COUNT=$((ABS_COUNT + 1))
        fi
        ;;
      *)
        case "$norm" in
          *..*) fail "the archive contains a path with '..' in it: $member — refusing to unpack it. Nothing was changed" ;;
          .env)
            REL_MEMBERS+=("$member")
            REL_COUNT=$((REL_COUNT + 1))
            continue
            ;;
        esac
        [ -n "$SESS_REL" ] || fail "the archive would write $member, but WA_SESSION_DIR is absolute ($SESS_ABS). Nothing was changed"
        case "$norm" in
          "$SESS_REL" | "$SESS_REL"/*) ;;
          *) fail "the archive would write $member, which is outside WA_SESSION_DIR ($SESS_REL) and is not .env. Nothing was changed" ;;
        esac
        if [ "$is_dir" = 0 ]; then
          REL_MEMBERS+=("$member")
          REL_COUNT=$((REL_COUNT + 1))
        fi
        ;;
    esac
  done <<<"$MEMBERS"
fi

STAMP="$(date +%F-%H%M%S)"

# The session and .env first: everything above proved the archive is sound, and a failure here
# still leaves the live database untouched.
if [ -n "$SESSION_BACKUP" ]; then
  if [ "$ABS_COUNT" -gt 0 ]; then
    tar xzPf "$SESSION_BACKUP" --no-wildcards -C / -- "${ABS_MEMBERS[@]}" || fail "could not unpack the absolute session members of $SESSION_BACKUP"
    mkdir -p "$SESS_ABS"
    say "restored session into $SESS_ABS (absolute WA_SESSION_DIR)"
  fi
  if [ "$REL_COUNT" -gt 0 ]; then
    tar xzf "$SESSION_BACKUP" --no-wildcards -C "$HAGZ_DIR" -- "${REL_MEMBERS[@]}" || fail "could not unpack $SESSION_BACKUP into $HAGZ_DIR"
    mkdir -p "$HAGZ_DIR/$SESS_REL"
    say "restored session and .env into $HAGZ_DIR"
  fi
fi

# Then the database. Keep the previous file instead of deleting it, and write through the
# symlink's target so the link stays in place.
if [ -f "$DB_REAL" ]; then
  KEPT="$DB_REAL.before-restore-$STAMP"
  mv "$DB_REAL" "$KEPT"
  say "kept the previous database at $KEPT"
fi
rm -f "$DB_REAL-wal" "$DB_REAL-shm"
mkdir -p "$(dirname "$DB_REAL")"
cp "$DB_BACKUP" "$DB_REAL"
if [ -L "$DB_PATH" ]; then
  say "restored database: $DB_REAL (DB_PATH is a symlink to it; the link is unchanged)"
else
  say "restored database: $DB_PATH"
fi

say "integrity: $INTEGRITY"
say "clinics: $CLINICS"
say "appointments: $(sqlite3 "$DB_REAL" 'SELECT COUNT(*) FROM appointment;')"
say "pending reminders: $(sqlite3 "$DB_REAL" 'SELECT COUNT(*) FROM reminder WHERE status = '"'"'pending'"'"';')"
say "next: start engine, then gateway, then scheduler, and check /health on all three"
