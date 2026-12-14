#!/bin/sh
# Use a fresh network namespace, not the host's loopback. Fixture HTTP servers work,
# but a test cannot touch production ports or an external WhatsApp endpoint.
set -eu
if [ "$(uname -s)" != Linux ] || ! command -v unshare >/dev/null || ! command -v ip >/dev/null; then
  echo 'Hagz tests require Linux with util-linux, iproute2 and user/network namespaces. Run them in an isolated Linux environment.' >&2
  exit 1
fi
exec unshare --user --map-root-user --net -- sh -eu -c '
  ip link set lo up
  exec "$@"
' hagz-tests "$@"
