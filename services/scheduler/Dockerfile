# syntax=docker/dockerfile:1
# AI Front Desk — scheduler image (T046). node-cron reminders + retention + admin alerts (US2+).
# Same tsx-from-source runtime mode as the engine (contracts exports TS). better-sqlite3
# is compiled in-container (R11) even though US2 hasn't wired it yet — keeps the image
# ready for T032 and consistent with the engine.
FROM node:24-bookworm-slim AS build
WORKDIR /app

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

RUN npm ci

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Pinned, not inherited (2026-12-11): appointment times are clinic-local wall clocks stored as
# written, and every conversion names its timezone explicitly. Pinning this stops a host's TZ from
# changing what a stored booking means, and keeps logs readable in clinic time. Compose sets it to
# ${CLINIC_TZ:-Africa/Cairo} per deployment.
ENV TZ=Africa/Cairo

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/package-lock.json ./package-lock.json
COPY db/ db/
COPY services/ services/
COPY --from=build /app/services/shared/dist/ services/shared/dist/

ENV SCHEDULER_PORT=3030
EXPOSE 3030
CMD ["node", "--import", "tsx/esm", "services/scheduler/src/index.ts"]