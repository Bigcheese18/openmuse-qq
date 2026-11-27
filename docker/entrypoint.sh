#!/usr/bin/env bash
# Container entry: start a virtual display (and VNC for the first login when asked), then openmuse-qq.
set -euo pipefail

case "${1:-start}" in
  start) ;;
  doctor|todos|done|reopen|try|help) exec node /app/src/main.mjs "$@" ;;
  *) exec "$@" ;;
esac

export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-openmuse}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
# Electron wants a machine id; minimal images have none.
if [ ! -s /etc/machine-id ]; then dbus-uuidgen --ensure >/dev/null 2>&1 || true; fi

DISPLAY_NUM="${DISPLAY#:}"
DISPLAY_NUM="${DISPLAY_NUM%%.*}"
rm -f "/tmp/.X${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM}"

PIDS=()
PASSFILE=""
cleanup() {
  set +e
  [ -n "$PASSFILE" ] && rm -f "$PASSFILE"
  for pid in "${PIDS[@]}"; do kill -TERM "$pid" 2>/dev/null; done
  pkill -TERM -x qq 2>/dev/null
  wait 2>/dev/null
}
trap cleanup EXIT

Xvfb "$DISPLAY" -screen 0 "${OPENMUSE_SCREEN:-1280x800x24}" -ac -nolisten tcp +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
PIDS+=("$!")
for _ in $(seq 1 50); do [ -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ] && break; sleep 0.1; done
if [ ! -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then
  echo "[openmuse-qq] Xvfb 没能在 $DISPLAY 启动：" >&2
  cat /tmp/xvfb.log >&2 || true
  exit 1
fi

# Only for logging in: QQ shows its QR code in its own window on the virtual display.
if [ "${OPENMUSE_VNC:-0}" = "1" ]; then
  VNC_ARGS=(-display "$DISPLAY" -forever -shared -rfbport 5900 -quiet)
  if [ -n "${OPENMUSE_VNC_PASSWORD:-}" ]; then
    PASSFILE="$(mktemp /tmp/openmuse-vnc.XXXXXX)"
    x11vnc -storepasswd "$OPENMUSE_VNC_PASSWORD" "$PASSFILE" >/dev/null
    VNC_ARGS+=(-rfbauth "$PASSFILE")
  else
    VNC_ARGS+=(-nopw)
  fi
  x11vnc "${VNC_ARGS[@]}" >/tmp/x11vnc.log 2>&1 &
  PIDS+=("$!")
  echo "[openmuse-qq] VNC 已开（容器 5900 端口）。用 SSH 隧道连上去扫码登录，登录后去掉 OPENMUSE_VNC=1 重启容器。"
fi

node /app/src/main.mjs start &
NODE_PID=$!
# Pass docker stop's SIGTERM on to Node, which finishes the batches it already holds before exiting.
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
