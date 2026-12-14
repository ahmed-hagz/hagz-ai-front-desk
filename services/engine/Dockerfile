# syntax=docker/dockerfile:1
# AI Front Desk — engine image (T046). Conversation + booking state machine + SQLite (research.md R4).
#
# MVP runtime mode: services run from TypeScript source via tsx — the same loader the dev
# and test scripts already use — because @ai-front-desk/contracts exports TS (`exports . →
# src/index.ts`), so even a compiled dist would need a TS-capable loader at runtime. A
# compile-to-dist production pass is deferred to hardening (T051/T052).
#
# better-sqlite3's native binding is compiled in-container (research.md R11): python3/make/g++
# are build-time-only and do NOT carry into the runtime stage.
FROM node:24-bookworm-slim AS build
WORKDIR /app

# Puppeteer is a workspace dependency (gateway's); skip its Chrome download here — this
# image never launches a browser (research.md R3 confines Chromium to the gateway).
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Native stack for better-sqlite3 (research.md R4/R11).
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

# Full install (devDeps included — tsx runs the service in this image). `npm ci` compiles
# better-sqlite3 natively here for the linux-x64-glibc target.
RUN npm ci

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Pinned, not inherited (2026-12-11): appointment times are clinic-local wall clocks stored as
# written, and every conversion names its timezone explicitly. Pinning this stops a host's TZ from
# changing what a stored booking means, and keeps logs readable in clinic time. Compose sets it to
# ${CLINIC_TZ:-Africa/Cairo} per deployment.
ENV TZ=Africa/Cairo

# Installed tree + source. Only the runtime entry differs per service image.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/package-lock.json ./package-lock.json
COPY db/ db/
COPY services/ services/
COPY --from=build /app/services/shared/dist/ services/shared/dist/
# Operator scripts that run inside this container (scripts/backup-db.ts).
COPY scripts/ scripts/

ENV ENGINE_PORT=3000
EXPOSE 3000
CMD ["node", "--import", "tsx/esm", "services/engine/src/main.ts"]