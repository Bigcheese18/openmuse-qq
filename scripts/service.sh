#!/usr/bin/env bash
# Keep openmuse-qq running in the background on a machine without Docker or systemd, for example a sandbox that an AI
# assistant drives through a command connector. It wraps scripts/run.sh in a loop that restarts it after a crash.
#
#   scripts/service.sh start     start in the background (does nothing when already running)
#   scripts/service.sh stop      stop it; QQ stops too
#   scripts/service.sh restart   stop, then start; while waiting for a login this brings up a fresh QR code
#   scripts/service.sh status    whether it is running, then `node src/main.mjs health`
#
# Output goes to <data dir>/run.log. Environment variables (OPENMUSE_*, DISPLAY) are passed on to scripts/run.sh.
# A normal stop (exit code 0) or being kicked offline (exit code 3: someone has to log in again) ends the loop.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN="$ROOT/scripts/run.sh"
DATA="${OPENMUSE_DATA_DIR:-$ROOT/data}"
LOG="$DATA/run.log"
say() { echo "[openmuse-qq] $*"; }

# The loop and run.sh both carry the full path of run.sh on their command line.
running() { pgrep -f -- "$RUN" >/dev/null 2>&1; }

start() {
  if running; then say "已在运行"; return 0; fi
  mkdir -p "$DATA"
  # $0 inside the loop is run.sh's path, so the loop's own command line names it too (see `running`).
  setsid nohup bash -c 'while :; do bash "$0"; code=$?; { [ "$code" = 0 ] || [ "$code" = 3 ]; } && break; sleep 10; done' "$RUN" \
    >> "$LOG" 2>&1 < /dev/null &
  sleep 2
  if running; then say "已在后台启动，日志：$LOG"; else say "没能启动，看日志：$LOG"; tail -n 20 "$LOG" >&2 || true; return 1; fi
}

stop() {
  if ! running; then say "没有在运行"; return 0; fi
  pkill -TERM -f -- "$RUN" || true
  for _ in $(seq 1 30); do running || break; sleep 1; done
  if running; then
    say "30 秒内没有停下，强制结束"
    pkill -KILL -f -- "$RUN" || true
    pkill -KILL -x qq 2>/dev/null || true
  fi
  say "已停止"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status)
    if running; then say "在运行"; else say "没有在运行"; fi
    node "$ROOT/src/main.mjs" health
    ;;
  *) echo "用法: scripts/service.sh start|stop|restart|status" >&2; exit 2 ;;
esac
