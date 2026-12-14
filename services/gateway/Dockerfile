# syntax=docker/dockerfile:1
# AI Front Desk — gateway image (T046). whatsapp-web.js transport + headless Chromium (research.md R3).
#
# Same tsx-from-source runtime mode as the engine (contracts exports TS). Chromium is the
# one thing that makes this image different: bundled Chrome for Testing is downloaded in
# the RUNTIME stage (research.md R3 — version parity with the pinned puppeteer), so the
# ~170 MB browser lands in the final image and the build stage skips it entirely
# (PUPPETEER_SKIP_DOWNLOAD). `--no-sandbox` + `--disable-dev-shm-usage` are baked into
# whatsapp.ts's PUPPETEER_ARGS (root container, R3).
FROM node:24-bookworm-slim AS build
WORKDIR /app

ENV PUPPETEER_SKIP_DOWNLOAD=true

# The gateway itself never opens the DB, but `npm ci` installs the whole workspace —
# the engine's better-sqlite3 compiles here too, so the toolchain stays in the build stage.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# All workspace manifests first so `npm ci` validates the workspace and layer-caches.
COPY package.json package-lock.json tsconfig.base.json ./
COPY scripts/ensure-contracts-built.mjs scripts/copy-assets.mjs scripts/
COPY services/shared/ services/shared/
COPY services/engine/package.json services/engine/package.json
COPY services/gateway/package.json services/gateway/package.json
COPY services/scheduler/package.json services/scheduler/package.json

RUN npm ci

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Pinned, not inherited (2026-12-11): appointment times are clinic-local wall clocks stored as
# written, and every conversion names its timezone explicitly. Pinning this stops a host's TZ from
# changing what a stored booking means, and keeps logs readable in clinic time. Compose sets it to
# ${CLINIC_TZ:-Africa/Cairo} per deployment.
ENV TZ=Africa/Cairo

# Chromium runtime libraries (whatsapp-web.js launches full Chrome; ca-certificates needed
# for the Chrome downloader too). Same set as puppeteer's documented Debian dependencies.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates fonts-liberation \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 \
    libexpat1 libfontconfig1 libgbm1 libglib2.0-0 libgtk-3-0 libnspr4 libnss3 \
    libpango-1.0-0 libpangocairo-1.0-0 libstdc++6 libx11-6 libx11-xcb1 libxcb1 \
    libxcomposite1 libxcursor1 libxdamage1 libxext6 libxfixes3 libxi6 libxrandr2 \
    libxrender1 libxss1 libxtst6 libdrm2 libxkbcommon0 libxshmfence1 libuuid1 \
    unzip wget curl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/package-lock.json ./package-lock.json

COPY services/gateway/chrome/ /app/chrome/

# Chrome for Testing (R3) — pinned to 131.0.6778.204 to match puppeteer@23.0.0.
# If a pre-downloaded bundle exists locally in services/gateway/chrome/chrome-linux64.zip, it is used.
# On a clean clone, it is automatically downloaded from Google's official Chrome for Testing CDN
# with SHA256 checksum verification.
ARG CHROME_VERSION=131.0.6778.204
ARG CHROME_SHA256=fba7d5e87cdcf0dc974c9ac8a0a9dbcf5686c935455d5e6beed337c6ada88bc2
ARG CHROME_URL=https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip

RUN mkdir -p /root/.cache/puppeteer/chrome /tmp/chrome-dl \
  && if [ -f /app/chrome/chrome-linux64.zip ]; then \
       echo "[gateway] Using local Chrome bundle"; \
       cp /app/chrome/chrome-linux64.zip /tmp/chrome-dl/chrome.zip; \
     else \
       echo "[gateway] Downloading Chrome for Testing ${CHROME_VERSION}..."; \
       (wget -q -O /tmp/chrome-dl/chrome.zip "${CHROME_URL}" || curl -fsSL -o /tmp/chrome-dl/chrome.zip "${CHROME_URL}"); \
     fi \
  && echo "${CHROME_SHA256}  /tmp/chrome-dl/chrome.zip" | sha256sum -c - \
  && unzip -o /tmp/chrome-dl/chrome.zip -d /root/.cache/puppeteer/chrome \
  && rm -rf /tmp/chrome-dl /app/chrome \
  && BIN=$(find /root/.cache/puppeteer/chrome -type f -path '*/chrome-linux64/chrome' | head -1) \
  && test -n "$BIN" && test -x "$BIN" \
  && echo "[gateway] Chrome ready: $BIN"

COPY db/ db/
COPY services/ services/
COPY --from=build /app/services/shared/dist/ services/shared/dist/

ENV GATEWAY_PORT=3010
EXPOSE 3010
CMD ["node", "--import", "tsx/esm", "services/gateway/src/index.ts"]