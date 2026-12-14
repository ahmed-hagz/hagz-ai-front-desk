# Deployment

## Requirements
Linux VPS (2 vCPU, 2-4 GB RAM), Docker with Compose v2, a domain with TLS. Node 22 only if you run without Docker.

## Steps
```bash
git clone <repo> hagz && cd hagz
cp .env.example .env        # fill LLM_*, INTERNAL_API_TOKEN, PORTAL_SESSION_SECRET, MEDIA_SIGNING_KEY
docker compose up -d --build
curl localhost:3020/health localhost:3010/health localhost:3030/health
```
Generate each secret with `openssl rand -hex 32`.

## First sign-in (do this before anything else)
The first account creates the clinic. With `ALLOW_SELF_SERVE_SIGNUP=false` (the shipped default)
the portal offers the signup form only while the database has no account at all, so the first
person to open the portal creates the clinic and becomes its owner. Every later account is made by
that owner from the portal (team section) or by the operator:

```bash
curl -X POST http://localhost:3020/api/clinics \
  -H "x-internal-token: $INTERNAL_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"عيادة النور","phone":"+20227355555","address":"١٢ شارع الجيش، القاهرة"}'
```

Open `http://localhost:3020/login`, press "عيادة جديدة", fill the clinic form, and you land in the
portal as its owner. Configure hours, doctors and prices on the setup checklist.

## WhatsApp
- QR mode: sign in to the portal and open **ربط واتساب / Channels**. The QR is shown there and
  refreshes on its own; scan it with the phone that owns the clinic number (Linked Devices), then
  keep the `wa-session` volume. The gateway's own `/qr` route is internal-only: it needs the
  `x-internal-token` header, so a browser opening `http://localhost:3010/qr` gets 401 by design.
- Cloud API mode: see `INTEGRATION.md`. Only `/webhook` goes through the public proxy.

## Reverse proxy
Proxy the portal (`127.0.0.1:3020`) and, for Cloud API, `/webhook` to the gateway (`127.0.0.1:3010`). Do not expose `/qr` or `/internal/*`. See the nginx example in `README.md`.

## Data and backups
SQLite (WAL) is on the `ai-db` volume at `/app/db-data/hagz.db`. The engine image ships no `sqlite3`
CLI, so back the file up from inside the container with the script that is already there:

```bash
docker compose exec engine node --import tsx/esm scripts/backup-db.ts /app/db-data/hagz-backup.db
docker compose cp engine:/app/db-data/hagz-backup.db ./hagz-backup-$(date +%F).db
```

Back up `wa-session` too in QR mode. A restore is: stop the stack, put the backup back as
`/app/db-data/hagz.db` on the volume, start the stack.

## Running without Docker
`README.md` has the manual steps (`npm install`, `.env`, `npm run typecheck`, `npm run dev`). Two
things the gateway needs there that Compose provides for you: a Chrome/Chromium binary on the host,
pointed at with `PUPPETEER_EXECUTABLE_PATH` if it is not the one puppeteer expects, and
`ENGINE_URL` as a bare host and port (`http://localhost:3000`) because the gateway appends the
route itself.

## Upgrades
`git pull && docker compose up -d --build`. Migrations run at start (`ensureColumn`).

## Checks after deploy
Send "hello" from a test phone, book a slot, confirm it appears in the portal, then cancel it. Check the reminder arrives.

## The host must not sleep or reboot silently (2026-12-11)

The gateway drops any inbound message whose own timestamp predates its `ready` boundary by more
than 30 seconds (`BACKLOG_GRACE_MS` in `services/gateway/src/receiveFilter.ts`). That is what keeps
the pairing-time history sync from answering months of old chats, but it has a hard consequence for
operations: if the host is paused, suspended, or rebooted, the linked session goes away, and every
message a patient sends while it is down is silently discarded on reconnect instead of being
answered. Nothing reaches the engine, so nothing appears in the logs or the portal.

For a clinic this is lost patients, not a cosmetic gap. On a cheap VPS or a laptop that sleeps:

- disable suspend/hibernate on the host, and set the container restart policy to `always`;
- run a liveness check on `GET /health` and alert when it fails;
- prefer the Cloud API transport for production, which receives webhooks that the provider retries
  instead of depending on a live browser session on the host;
- after any unplanned restart, tell the clinic's staff to ask patients to resend anything sent
  during the outage, because the gateway will not deliver it.

