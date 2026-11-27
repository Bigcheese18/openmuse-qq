#!/usr/bin/env bash
# Run openmuse-qq on a machine without Docker (a VPS, a container or sandbox that cannot run Docker); the Docker image uses it too.
# Reuses the X display if one is already running, otherwise starts Xvfb; opens VNC for the first login when asked;
# then runs `node src/main.mjs start` (extra arguments are passed on) and forwards stop signals to it.
#
#   DISPLAY=:99               display to use, or to create when nothing listens on it
#   OPENMUSE_VNC=1            start x11vnc on port 5900 to scan the QR code; turn it off again after logging in
#   OPENMUSE_VNC_PASSWORD=…   VNC password (recommended)
#   OPENMUSE_VNC_LISTEN=all   listen on every interface instead of 127.0.0.1 (set by the Docker image, whose port
#                             is published on the host's 127.0.0.1 only)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-$(id -u)}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
# Electron wants a machine id; minimal images have none.
if [ ! -s /etc/machine-id ] && [ -w /etc ]; then dbus-uuidgen --ensure >/dev/null 2>&1 || true; fi

DISPLAY_NUM="${DISPLAY#:}"
DISPLAY_NUM="${DISPLAY_NUM%%.*}"
SOCKET="/tmp/.X11-unix/X${DISPLAY_NUM}"
PIDS=()
PASSFILE=""
cleanup() {
  set +e
  [ -n "$PASSFILE" ] && rm -f "$PASSFILE"
  for pid in "${PIDS[@]}"; do kill -TERM "$pid" 2>/dev/null; done
  wait 2>/dev/null
}
trap cleanup EXIT

if [ -S "$SOCKET" ]; then
  echo "[openmuse-qq] 使用已有的显示 $DISPLAY"
else
  if ! command -v Xvfb >/dev/null; then
    echo "[openmuse-qq] 缺少 Xvfb：先运行 scripts/install.sh（或 apt-get install xvfb）" >&2
    exit 1
  fi
  rm -f "/tmp/.X${DISPLAY_NUM}-lock"
  Xvfb "$DISPLAY" -screen 0 "${OPENMUSE_SCREEN:-1280x800x24}" -ac -nolisten tcp +extension GLX +render -noreset >/tmp/openmuse-xvfb.log 2>&1 &
  PIDS+=("$!")
  for _ in $(seq 1 50); do [ -S "$SOCKET" ] && break; sleep 0.1; done
  if [ ! -S "$SOCKET" ]; then
    echo "[openmuse-qq] Xvfb 没能在 $DISPLAY 启动：" >&2
    cat /tmp/openmuse-xvfb.log >&2 || true
    exit 1
  fi
fi

# Only for logging in: QQ shows its QR code in its own window on the display.
if [ "${OPENMUSE_VNC:-0}" = "1" ]; then
  if ! command -v x11vnc >/dev/null; then
    echo "[openmuse-qq] 缺少 x11vnc：先运行 scripts/install.sh（或 apt-get install x11vnc）" >&2
    exit 1
  fi
  VNC_ARGS=(-display "$DISPLAY" -forever -shared -rfbport 5900 -quiet)
  [ "${OPENMUSE_VNC_LISTEN:-localhost}" = "all" ] || VNC_ARGS+=(-localhost)
  if [ -n "${OPENMUSE_VNC_PASSWORD:-}" ]; then
    PASSFILE="$(mktemp /tmp/openmuse-vnc.XXXXXX)"
    x11vnc -storepasswd "$OPENMUSE_VNC_PASSWORD" "$PASSFILE" >/dev/null
    VNC_ARGS+=(-rfbauth "$PASSFILE")
  else
    VNC_ARGS+=(-nopw)
  fi
  x11vnc "${VNC_ARGS[@]}" >/tmp/openmuse-x11vnc.log 2>&1 &
  PIDS+=("$!")
  echo "[openmuse-qq] VNC 已开在 5900 端口：用 SSH 隧道连上去扫码，登录后去掉 OPENMUSE_VNC=1 重启。"
fi

node "$ROOT/src/main.mjs" start "$@" &
NODE_PID=$!
# Pass SIGTERM/SIGINT on to Node, which finishes the webhook batches it holds before exiting.
# A trapped signal makes `wait` return early (128+n), so wait again until it reports Node's own exit status.
forwarded=0
trap 'forwarded=1; kill -TERM "$NODE_PID" 2>/dev/null' TERM INT
status=0
while :; do
  forwarded=0
  wait "$NODE_PID" && status=0 || status=$?
  [ "$forwarded" = 1 ] || break
done
exit "$status"
