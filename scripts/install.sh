#!/usr/bin/env bash
# One-time setup on Debian / Ubuntu without Docker: system packages, Linux QQ (into /opt/QQ), the native bootstrap.
# Run it from anywhere inside the repository, as root or with sudo available:
#   scripts/install.sh
#   QQ_DEB_URL=https://…/linuxqq.deb scripts/install.sh    # when the automatic QQ download is blocked
#   SKIP_QQ=1 scripts/install.sh                             # QQ is already installed
# Node.js 22+ must already be installed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SUDO=""
[ "$(id -u)" -eq 0 ] || SUDO="sudo"
say() { echo "[openmuse-qq] $*"; }
die() { echo "[openmuse-qq] $*" >&2; exit 1; }

command -v apt-get >/dev/null || die "只支持 Debian / Ubuntu（需要 apt-get）"
command -v node >/dev/null || die "先装 Node.js 22 或更高版本"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || die "Node.js 版本是 $(node -v)，需要 22 或更高"
case "$(uname -m)" in x86_64|aarch64) ;; *) die "只支持 x64 和 arm64，这台是 $(uname -m)" ;; esac

say "安装系统依赖"
export DEBIAN_FRONTEND=noninteractive
$SUDO apt-get update
# Debian 13 / Ubuntu 24.04 and later renamed several libraries with a t64 suffix: take whichever name exists.
pick() { for name in "$@"; do if apt-cache show "$name" >/dev/null 2>&1; then echo "$name"; return; fi; done; }
# poppler-utils and catdoc read the text of PDF and old Office files posted in groups (src/extract.mjs);
# x11-apps has xwd, which `node src/main.mjs qr` uses to screenshot the QR code for logging in without VNC.
PKGS=(ca-certificates cmake g++ make xvfb x11vnc x11-apps xauth dbus procps fonts-wqy-zenhei xdg-utils poppler-utils catdoc
      libgbm1 libnss3 libnspr4 libxss1 libxtst6 libnotify4 libsecret-1-0 libdrm2 libxkbcommon0 libxcomposite1
      libxdamage1 libxrandr2 libxshmfence1 libuuid1)
for alternatives in "libasound2t64 libasound2" "libgtk-3-0t64 libgtk-3-0" "libatk-bridge2.0-0t64 libatk-bridge2.0-0" \
                    "libatk1.0-0t64 libatk1.0-0" "libcups2t64 libcups2" "libglib2.0-0t64 libglib2.0-0"; do
  # shellcheck disable=SC2086
  name="$(pick $alternatives)"
  [ -n "$name" ] && PKGS+=("$name")
done
$SUDO apt-get install -y --no-install-recommends "${PKGS[@]}"

if [ "${SKIP_QQ:-0}" = "1" ]; then
  say "跳过 QQ 安装（SKIP_QQ=1）"
elif [ -x /opt/QQ/qq ]; then
  say "已装有 Linux QQ：$(node -p 'require("/opt/QQ/resources/app/package.json").version' 2>/dev/null || echo 版本未知)，不重装"
else
  say "下载 Linux QQ"
  TMP="$(mktemp -d)"
  # Node's fetch ignores HTTPS_PROXY unless told to; machines that only reach the internet through a proxy need it.
  if [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ]; then export NODE_USE_ENV_PROXY=1; fi
  TARGETARCH="$(dpkg --print-architecture)" QQ_DEB_URL="${QQ_DEB_URL:-}" node "$ROOT/docker/install-qq.mjs" "$TMP/linuxqq.deb"
  # apt resolves the libraries QQ's package declares.
  $SUDO apt-get install -y --no-install-recommends "$TMP/linuxqq.deb"
  rm -rf "$TMP"
fi

say "编译原生引导器"
(cd "$ROOT" && node scripts/build-native.mjs --no-tests)

say "检查环境"
node "$ROOT/src/main.mjs" doctor
say "装好了。首次登录：scripts/service.sh start，等 20 秒后 node src/main.mjs qr 截屏扫码；也可以用 VNC：OPENMUSE_VNC=1 OPENMUSE_VNC_PASSWORD=… scripts/run.sh"
