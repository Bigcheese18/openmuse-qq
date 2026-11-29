#!/usr/bin/env bash
# Container entry: `start` (the default) runs scripts/run.sh, the same launcher used without Docker;
# the other openmuse-qq commands run directly; anything else is executed as given.
set -euo pipefail

case "${1:-start}" in
  start)
    [ "$#" -gt 0 ] && shift
    # The VNC port is published on the host's 127.0.0.1 only (compose.yaml), so inside the container it listens on all interfaces.
    export OPENMUSE_VNC_LISTEN=all
    exec /app/scripts/run.sh "$@" ;;
  doctor|help|groups|replay|new|watch) exec node /app/src/main.mjs "$@" ;;
  *) exec "$@" ;;
esac
