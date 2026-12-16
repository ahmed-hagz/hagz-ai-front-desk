#!/usr/bin/env bash
# Hagz — shared .env loader for the shell scripts (2026-12-10).
#
# Sourced by backup.sh and restore.sh. Cron does not read .env, so each script sources it
# itself. The shell splits an unquoted value at its spaces, so `CLINIC_NAME_EN=Al Noor Clinic`
# runs `Noor` as a command and kills the script with exit 127 and a confusing message. This
# loader names the line and the fix before anything is sourced.
#
#   . "$(dirname "${BASH_SOURCE[0]}")/env-check.sh"
#   hagz_load_env "$HAGZ_DIR"

hagz_load_env() {
  local dir="${1:?hagz_load_env needs the install directory}"
  local env_file="$dir/.env"
  [ -f "$env_file" ] || { echo "FATAL: no .env at $env_file" >&2; exit 1; }

  local lineno=0 line key value trimmed bare bad=0
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    case "$line" in '' | '#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    case "$key" in
      [A-Za-z_][A-Za-z0-9_]*) ;;
      *) continue ;;
    esac
    value="${line#*=}"
    trimmed="$value"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"   # drop trailing spaces / CR
    # `CLINIC_TZ=Africa/Cairo # Cairo time` is legitimate: the shell keeps "value # comment" as one
    # word, so the space is not a word split. Drop a trailing " #..." before the test, and keep the
    # comment out of the suggested line (quoting it into the value would make it invalid).
    bare="$trimmed"
    case "$trimmed" in
      *[[:space:]]#*) bare="$(printf '%s' "$trimmed" | sed 's/[[:space:]]#.*$//')" ;;
    esac
    case "$bare" in
      \"* | \'*) continue ;;                            # already quoted
      *[[:space:]]*)
        echo "FATAL: $env_file line $lineno: $key has unquoted spaces, and the shell would run the second word as a command." >&2
        echo "       Quote the value and leave the comment outside it:  $key=\"$bare\"   # your comment" >&2
        bad=1
        ;;
    esac
  done <"$env_file"
  [ "$bad" -eq 0 ] || exit 1

  set -a
  # shellcheck disable=SC1090
  . "$env_file"
  set +a
}
