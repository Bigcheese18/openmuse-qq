# syntax=docker/dockerfile:1
# openmuse-qq: Linux QQ NT + native hook + group-message collector for Muse, headless (Xvfb), no WebUI.

FROM node:22-bookworm-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ make ninja-build \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY native/ native/
COPY scripts/ scripts/
RUN node scripts/build-native.mjs --no-tests

FROM node:22-bookworm-slim
ARG TARGETARCH
ARG INSTALL_QQ=1
ARG QQ_DEB_URL=""
ENV DEBIAN_FRONTEND=noninteractive
# QQ NT is an Electron app: it needs a (virtual) X display and the usual Chromium libraries.
# x11vnc is only started when OPENMUSE_VNC=1, for the first QR-code login; x11-apps has xwd, which `qr` uses to
# screenshot the QR code instead.
# poppler-utils and catdoc read the text of PDF and old Office files posted in groups.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates catdoc dbus fonts-wqy-zenhei poppler-utils procps tini x11-apps x11vnc xauth xdg-utils xvfb \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libegl1 libexpat1 \
    libfontconfig1 libgbm1 libgdk-pixbuf-2.0-0 libgl1 libglib2.0-0 libgtk-3-0 libnotify4 libnspr4 libnss3 \
    libpango-1.0-0 libpangocairo-1.0-0 libsecret-1-0 libuuid1 libx11-6 libx11-xcb1 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libxrender1 libxshmfence1 libxss1 libxtst6 \
    && rm -rf /var/lib/apt/lists/*

COPY docker/install-qq.mjs /tmp/install-qq.mjs
RUN if [ "$INSTALL_QQ" = "1" ]; then \
      TARGETARCH="$TARGETARCH" QQ_DEB_URL="$QQ_DEB_URL" node /tmp/install-qq.mjs /tmp/linuxqq.deb && \
      (dpkg -i /tmp/linuxqq.deb || (apt-get update && apt-get install -f -y --no-install-recommends && rm -rf /var/lib/apt/lists/*)) && \
      rm -f /tmp/linuxqq.deb; \
    fi && rm -f /tmp/install-qq.mjs

WORKDIR /app
COPY --from=builder /app/native/bin ./native/bin
# No npm dependencies: only Node's standard library.
COPY package.json LICENSE NOTICE.md ./
COPY native/session.cjs native/receive.cjs ./native/
COPY src/ ./src/
COPY scripts/run.sh ./scripts/run.sh
COPY config/openmuse-qq.example.json ./config/
COPY docker/entrypoint.sh /usr/local/bin/openmuse-entrypoint.sh
RUN chmod +x /usr/local/bin/openmuse-entrypoint.sh /app/scripts/run.sh && mkdir -p /app/config /app/data

ENV NODE_ENV=production \
    DISPLAY=:99 \
    TZ=Asia/Shanghai \
    OPENMUSE_CONFIG=/app/config/openmuse-qq.json \
    OPENMUSE_DATA_DIR=/app/data \
    OPENMUSE_QQ_ROOT=/opt/QQ \
    OPENQQ_QQ_NO_SANDBOX=1 \
    OPENQQ_QQ_DISABLE_GPU=1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/openmuse-entrypoint.sh"]
CMD ["start"]
