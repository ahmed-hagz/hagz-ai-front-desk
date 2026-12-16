#!/bin/sh
# Run the engine test files from inside an EXTRACTED ARCHIVE, never from the working tree.
#
#   scripts/suite.sh <extracted-tree> <file-list...>
#
# 2026-12-15: the previous helper hardcoded the working-tree path, so every "fresh extraction" run
# reported a result about a different tree than the archive under review. This one prints where it
# ran and which archive it is, and refuses the working tree outright.
set -eu
tree=${1:?usage: scripts/suite.sh <extracted-tree> <file...>}
shift
case "$tree" in
  /home/sandbox/hagz|/home/sandbox/hagz/)
    echo "refusing to run: $tree is the working tree, not an extracted archive" >&2
    exit 2
    ;;
esac
[ -d "$tree/services/engine/test" ] || { echo "not an extracted archive: $tree" >&2; exit 2; }
echo "pwd=$(cd "$tree/services/engine" && pwd)"
# A digest anyone can recompute from the same extraction: no dependency on the zip's own hash.
echo "tree-digest=$(cd "$tree" && find . -type f -not -path './node_modules/*' -not -path '*/node_modules/*' -not -path './.git/*' -not -path '*/dist/*' -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)"
# The build is part of the verdict (2026-12-16). A suite can be green on a tree that does not
# compile, because the test runner does not type-check: that is not evidence about a deployable
# archive. Type errors stop the run before a single test is reported.
echo "build:"
if ( cd "$tree" && npm run build >/tmp/suite-build.log 2>&1 ); then
  echo "build=ok type-errors=0"
else
  echo "build=FAILED"
  grep -E "error TS" /tmp/suite-build.log | head -20
  exit 3
fi
cd "$tree/services/engine"
fail=0
for f in "$@"; do
  out=$(sh ../../scripts/test-offline.sh node --import tsx/esm --import ./test/db-env.ts --test "$f" 2>&1) || true
  if printf '%s' "$out" | grep -q "^# fail 0$"; then
    printf 'PASS %s\n' "$f"
  else
    printf 'FAIL %s\n' "$f"
    printf '%s\n' "$out" | grep -E "^(not ok|# fail)|AssertionError|error: " | head -8
    fail=1
  fi
done
exit $fail
