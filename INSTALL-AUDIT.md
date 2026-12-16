# Install audit — DEPLOYMENT.md followed from an empty state

The class a buyer meets first. I copied the project to a clean directory, created `.env` from
`.env.example`, filled only what `DEPLOYMENT.md` says to fill (`LLM_*`, `INTERNAL_API_TOKEN`,
`PORTAL_SESSION_SECRET`, `MEDIA_SIGNING_KEY`), and asserted each step against what the doc claims.

Docker is not available in this environment, so the Compose steps were checked by reading
`docker-compose.yml` and the three Dockerfiles, and everything else was executed for real with the
same environment the containers receive. Each row says which it was.

| # | Step as documented | What the doc claims | How checked | Result |
|---|--------------------|---------------------|-------------|--------|
| 1 | `cp .env.example .env`, fill the four secrets | those four are all a deployment needs | booted the engine with exactly those values and nothing else | engine starts, `/health` 200, `PORTAL_SESSION_SECRET` and `MEDIA_SIGNING_KEY` enforced (a short secret throws at boot) |
| 2 | `docker compose up -d --build` | engine + gateway + scheduler come up | read compose + Dockerfiles: `env_file: .env`, in-network overrides, healthchecks, volumes | **one gap fixed**: the engine image did not copy `scripts/`, so nothing operator-facing could run in the container; it does now |
| 3 | `curl localhost:3020/health localhost:3010/health localhost:3030/health` | three health endpoints answer | port maps read (3020→3000, 3010→3010, 3030→3030); engine `/health` and gateway `/health` exercised live | ok |
| 4 | (not documented) get the first account | nothing said | fresh DB, `ALLOW_SELF_SERVE_SIGNUP=false`: the login page showed **no signup form** and the notice "ask your operator", while the signup API accepted the first account (200) | **fixed**: the page offers the form while no account exists, and `DEPLOYMENT.md` now has a "First sign-in" section |
| 5 | configure the clinic (hours, doctors, prices) | the checklist covers it | owner browser flow drives every field through the UI | ok |
| 6 | QR mode: open `http://localhost:3010/qr` in a browser and scan | the QR appears | live: with `INTERNAL_API_TOKEN` set (as step 1 says), the gateway answers **401** because `/qr` is internal-only | **fixed in the doc**: the portal's Channels page is the QR now (it is the product's own screen); the 401 is documented as by design |
| 7 | a patient message gets a reply | gateway forwards to the engine, reply comes back | live: with the shipped `ENGINE_URL` value the gateway posted to `/internal/event/internal/event` and got **404**; with a bare host and port it got a reply | **fixed**: `.env.example` gives the base URL only, and the manual-setup section says so |
| 8 | a booking is created | booking lands in the portal | browser flow: bot conversation books, appointment appears in the portal, reschedule works | ok |
| 9 | a reminder fires | scheduler POSTs the gateway | scheduler test proves the POST shape, the header and the retry rules; compose supplies `GATEWAY_URL` and the shared secret | ok by test; not exercised end to end here (no Compose) |
| 10 | backup: `sqlite3 hagz.db ".backup backup.db"` | operator can back up | engine image ships no `sqlite3` CLI, and the file is on a named volume | **fixed**: `scripts/backup-db.ts` (better-sqlite3 `.backup()`, runs in the container) plus the two documented commands |
| 11 | upgrade: `git pull && docker compose up -d --build` | migrations run at start | `migrations.test.ts` covers the upgrade path on a pre-tenant volume | ok |
| 12 | reverse proxy the portal, `/webhook` public, never `/qr` or `/internal/*` | internal routes stay private | live: `/internal/clinic/:id` answers 401 without the shared secret | ok |
| 13 | "Node 22 only if you run without Docker" | README covers it | ran the manual path: engine boots; the gateway needs a Chrome binary and `PUPPETEER_EXECUTABLE_PATH`, and `ENGINE_URL` without a path | **fixed**: `DEPLOYMENT.md` now points at README and names both |

## What a buyer would have hit, in order

1. No way to create the first account. The page told them to ask an operator that does not exist.
2. `ENGINE_URL` as shipped in `.env.example` gives every message a 404 on a manual install.
3. The documented QR step answers 401.
4. The documented backup command cannot run in the shipped image.

All four are fixed. What is still assumed but not stated anywhere: the clinic's WhatsApp number must
be a real phone with WhatsApp installed (QR mode), a `LLM_API_KEY` with credit, and TLS in front of
the portal if it is exposed beyond the host. Those are properties of the buyer's accounts, not of
this code, so they belong in the doc as prerequisites rather than as bugs; I have not added them yet.

## Not verifiable in this environment

Compose itself (no Docker here), real WhatsApp delivery, a real server deployment, two engine
replicas. The supported shape stays one engine process, one SQLite file, one gateway per number.
