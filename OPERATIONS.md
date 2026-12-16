# Hagz — operator runbook

For whoever installs, runs and maintains Hagz for a clinic. Every command here was run on
2026-12-10 in a clean install (fresh unzip, `npm ci` from scratch) and the output is quoted
in the drill report that came with this file. Docker was not available on the machine used
for the drill, so the manual path is the one that was actually exercised.

Three processes make up one install:

| Service | Default port | What it does | Without it |
| --- | --- | --- | --- |
| engine | 3000 | understands messages, books, serves the portal | nothing answers a patient |
| gateway | 3010 | the WhatsApp session, sends and receives | no message reaches the engine |
| scheduler | 3030 | reminders, retention, daily cleanup | no reminders are sent |

They share **one** SQLite file (`DB_PATH`). Never give them different paths.

---

## 1. Settings a clinic needs

Copy `.env.example` to `.env` in the repository root and fill it in. The services read that
file at boot. The values below are the ones that decide whether a process is allowed to start.

| Key | Required | Notes |
| --- | --- | --- |
| `GATEWAY_CLINIC_ID` | gateway | Which clinic this WhatsApp session serves. Required with no default: a gateway that guesses stamps every message with clinic 1, so a second clinic is answered with the first one's doctors and hours. The boot gate refuses to start without it |
| `INTERNAL_API_TOKEN` | always | Shared secret for engine ↔ gateway ↔ scheduler. At least 16 characters, and not a placeholder. `openssl rand -hex 32`. Required in every environment, not only production |
| `PORTAL_SESSION_SECRET` | production | Signs portal sessions. At least 32 characters. `openssl rand -hex 32` |
| `MEDIA_SIGNING_KEY` | production | Signs media links. At least 32 characters. `openssl rand -hex 32` |
| `LLM_API_KEY` | production | The model provider key. Without it the engine cannot answer anyone |
| `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL` | as needed | `groq` (default), `gemini`, or `custom` with your own OpenAI-compatible URL |
| `DB_PATH` | recommended | Absolute path to the shared SQLite file. Empty means `db/hagz.db` in the repo, which all three services resolve to the same file; set it explicitly so a redeploy cannot move the data |
| `CLINIC_TZ` | recommended | IANA zone for the clinic, e.g. `Africa/Cairo` |
| `GATEWAY_URL` | for reminders | The gateway's base URL, e.g. `http://127.0.0.1:3010`. Unset means reminders stay idle |
| `WA_SESSION_DIR` | pairing | Where the WhatsApp session is stored. Back it up, or you re-pair. Relative or absolute; both restore to the same place |
| `ENGINE_HOST` | bind | Interface the engine listens on. Default `127.0.0.1`. Set `0.0.0.0` only inside a container or when a proxy on another host must reach it |
| `SCHEDULER_HOST` | bind | Same for the scheduler. Default `127.0.0.1` |
| `PHONE_MAP_FILE` | optional | Where the phone → WhatsApp chat map is kept. Default `data/phone_to_chat.json` in the repo; Compose sets its own volume path |
| `META_GRAPH_VERSION` | cloud only | Graph API version, default `v26.0`. Do not pin `v21.0`: it stops being available on 21 January 2027 |
| `WHATSAPP_TRANSPORT` | optional | Empty for `whatsapp-web.js` QR pairing, `cloud` for the Meta Cloud API (then `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID` and `META_WEBHOOK_VERIFY_TOKEN` are required) |
| `ALLOW_SELF_SERVE_SIGNUP` | optional | `false` unless you run your own billing and abuse handling |

`NODE_ENV` decides which of these are mandatory. Write it exactly as `production` (or `prod`);
the gate reads it case-insensitively and refuses to start on any value it does not recognise,
so `Production` cannot quietly fall out of the production rules.

**Test-only settings.** `WA_TEST_ALLOW_ONLY` (and its companion `WA_TEST_VERIFIED_LID`) limits
every inbound and outbound message to one allowlisted number. They exist for a controlled test
run. Leave both unset for a clinic: with `WA_TEST_ALLOW_ONLY` set, every other patient is
dropped without a reply. In production the services now refuse to start with it set; outside
production they start and print a `TEST MODE` warning on every boot.

### The boot gate

Each service checks its settings before it opens a port and refuses to start when they are
unsafe. Real output from an empty environment (`NODE_ENV=production`, no `.env`):

```
$ node --import tsx/esm services/engine/src/main.ts
[FATAL] refusing to start — run settings are not safe for a clinic:
  - INTERNAL_API_TOKEN is not set (generate one with: openssl rand -hex 32)
  - PORTAL_SESSION_SECRET is not set (generate one with: openssl rand -hex 32)
  - MEDIA_SIGNING_KEY is not set (generate one with: openssl rand -hex 32)
  - LLM_API_KEY is not set; the engine cannot answer a patient without a model provider
See OPERATIONS.md (section 1) for the required settings.
(exit code 1)
```

and with the test allowlist left set in production:

```
$ NODE_ENV=production WA_TEST_ALLOW_ONLY=201001234567 node --import tsx/esm services/gateway/src/index.ts
[FATAL] refusing to start — run settings are not safe for a clinic:
  - WA_TEST_ALLOW_ONLY is set with NODE_ENV=production; the test allowlist drops every patient except one number. Unset it to serve real patients
(exit code 1)
```

Warnings do not stop a boot but must be read: a scheduler with no `GATEWAY_URL` prints that
no patient will get a reminder, and a development boot without `PORTAL_SESSION_SECRET` prints
that portal sign-in stays unavailable.

---

## 2. Install

Node 22 or 24 (`engines` in `package.json`). `better-sqlite3` is a native module: on a Linux
host it needs nothing extra, on Windows it needs the Visual Studio C++ build tools.

**Two dependencies that are not packages, and that decide whether the clinic has a working day:**

| What | What you need | What happens if you skip it |
| --- | --- | --- |
| LLM provider key | A **paid** key, with a daily request allowance you have checked against the clinic's traffic (a few hundred requests a day per clinic is the floor; a busy clinic is more) | A free tier exhausts in a day. From that point every patient gets the apology line until it resets — the engine retries once, then apologises rather than inventing an answer, so it looks like a polite outage, not an error |
| WhatsApp transport | `whatsapp-web.js`, an **unofficial** client that drives WhatsApp Web through a headless browser | WhatsApp can log the number out or block it, without notice. Messages that arrive while the gateway is down are **not** replayed — they are lost. Meta's **Cloud API** (`WHATSAPP_TRANSPORT=cloud`) is the durable path and the one to move to as soon as the clinic can carry a Meta app |

Also needed on the host: `sqlite3` (used by every backup, restore and check below —
`apt install sqlite3`), `tar`, `psmisc` (or `lsof`) for the restore check that no service still
holds the database open, and `openssl` for generating the secrets.

```bash
sudo apt install sqlite3 tar psmisc
```

`restore.sh` stops with a clear message if neither `fuser` (psmisc) nor `lsof` is installed: it
cannot tell whether a service still holds the database, and replacing a live database corrupts it.

```bash
unzip hagz-final-tree-<date>.zip
cd hagz
npm ci --include=dev       # from scratch, ~20 s, 426 packages
npm run typecheck          # all four workspaces must be silent
npm run test               # engine + gateway + scheduler + contracts + XSS
npm run test:cross-tenant  # tenancy isolation
```

`--include=dev` matters. If `NODE_ENV=production` is exported in your shell (which happens as
soon as you `source .env` for a backup or a database check), plain `npm ci` silently skips the
devDependencies — 344 packages instead of 426 — and the typecheck and test commands then fail
with missing type declarations. Either use the flag as above, or install in a shell that has
not sourced `.env`.

`npm test` runs every workspace suite and the XSS page test. A red run is a stop sign: do not
put a clinic on a build whose tests fail.

---

## 3. Start

Create `.env` (section 1), then start each service in its own terminal, or under systemd /
supervisor, or with `docker compose up -d` if Docker is available on the host.

A full `npm ci --include=dev` builds the shared contracts used by these source commands.
An install with `--omit=dev` or `--ignore-scripts` needs a separately built release.

Start the engine first, provision the clinic in the portal, then set `GATEWAY_CLINIC_ID` to
that clinic's actual ID before starting the gateway. Fresh installs do not seed a demo clinic.
Meta inbound events require an active mapping for their exact `phone_number_id`; unmapped
numbers are refused rather than routed to another clinic.

The engine limits each sender per clinic to bursts of 16 text turns and 3 media turns,
refilling one every 5 and 30 seconds respectively. At most 2 media turns run concurrently per
clinic. The process-wide budget, including large uploads not yet assigned to a clinic, is two
slots per clinic in the database (minimum two). Large or chunked uploads have a 15-second
wall-clock deadline and receive HTTP 408 if it expires. Inbound JSON is limited to 25 MiB and
decoded media to 8 MiB. Oversized requests
receive HTTP 413; busy or rate-limited requests receive HTTP 429. These limits reset at restart
and are per process, not shared across replicas.

Automated tests use an injected, in-process fake WhatsApp sender. The live browser and Cloud
senders reject Node test workers before opening a profile or a network connection. The npm test
commands also use a Linux network namespace with only their own loopback; the host gateway and
external network are unreachable. Use a Linux environment with `unshare`, `ip` and unprivileged
namespaces. If isolation cannot be set up, the test runner stops rather than running unisolated.
Manual handset checks require a separate WhatsApp number and `WA_TEST_SESSION_DIR`. Set
`WA_TEST_SENDER_ACCOUNT` to that test number in international digits; it must match the linked
account before Hagz sends a reply. Do not pair the clinic number for a handset check.

The manual scripts under `scripts/live-*` (and `scripts/load-test.ts`, `scripts/check-*.ts`) are not
part of `npm test`. They start their own engine in-process on a random loopback port against a
throwaway SQLite file, and `live-*` calls a real model provider, so they need network access and
cannot run inside the offline test runner. Never point them at a running gateway, and never run
them with a real clinic database or the clinic WhatsApp profile. The live transport refuses the historical internal fixture
block `+20 10 0000 0000` through `+20 10 0000 9999`, including its domestic and WhatsApp phone-ID
forms. These numbers are blocked by Hagz, not reserved by carriers; do not use them for live
checks. Use opaque synthetic identities in new tests where possible.

Outbound WhatsApp requires recorded prior inbound for the same clinic, WhatsApp account and exact
chat identity. The gateway records this only after a verified incoming message, not from contacts,
appointments, imported chat maps, or engine request logs. Existing installs therefore start
without proof until a patient writes to the upgraded gateway. Browser-linked reminders can send
later if a verified inbound was recorded less than 30 days ago and the session is online. After
30 days of silence, the patient must message the clinic again. Blocked reminders do not replay
automatically. Cloud API sends are limited to
24 hours after the patient's last message; template sends are disabled pending an opt-in workflow.
Refusals (clinic, recipient, path, time and reason) are in `refused_send` in the gateway's private
`outbound-proof.sqlite` under `WA_SESSION_DIR` (or `WA_OUTBOUND_DB_PATH`). Back it up as private
patient data along with the WhatsApp session. Do not publish it or restore it to another account.

```bash
# engine
node --import tsx/esm services/engine/src/main.ts
# expected first line: [engine] up — ENGINE_PORT=3000, ENGINE_HOST=127.0.0.1, CLINIC_TZ=Africa/Cairo

# gateway (needs Chromium; whatsapp-web.js launches it)
node --import tsx/esm services/gateway/src/index.ts
# expected: [gateway] HTTP (loopback-only) on :3010 — /health, /qr
#           [gateway] session status: qr
#           [gateway] WhatsApp client ready

# scheduler
node --import tsx/esm services/scheduler/src/index.ts
# expected: [scheduler] up — SCHEDULER_PORT=3030, reminders tick armed, TELEGRAM=(unset)
```

For a production host build once and run the compiled output, or run these under a process
supervisor that restarts on exit. `npm run dev` (tsx watch) is for development only.

Both entry styles work, and both were started and health-checked (2026-12-10):

```bash
npm run build                       # tsc for all four workspaces + copies prompts, locales, qrcode
node services/engine/dist/main.js       # same three services, compiled
node services/gateway/dist/index.js
node services/scheduler/dist/index.js
```

`npm run build` also builds `services/shared` into `dist` and copies the non-TypeScript files
(the prompts, the i18n locale JSON, the bundled qrcode script) into it: `tsc` emits only
JavaScript, and a compiled service that cannot find its prompts or locales fails at startup with
`Cannot find module './locales/en.json'`. The build/dev/test/typecheck scripts rebuild
`services/shared` automatically when its `dist` is missing or older than its sources.

### What is reachable from outside

The engine and the scheduler listen on **127.0.0.1** by default, and the gateway does too
(`GATEWAY_BIND=127.0.0.1`). Nothing of Hagz is meant to be reachable from the internet: the
portal is reached through nginx on the same host, and WhatsApp traffic goes out from the
gateway, not in.

So on a VPS:

```bash
ss -ltnp | grep -E '3000|3010|3030'      # every line must say 127.0.0.1, never 0.0.0.0
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw enable
```

If you deliberately set `ENGINE_HOST=0.0.0.0` (a container network, a private LAN), the firewall
is now the only thing between the portal and the internet. Keep it closed.

### The first-run claim

A fresh install has no account, so the first signup is allowed even with
`ALLOW_SELF_SERVE_SIGNUP=false` — otherwise there is no way in. That exception belongs to the
operator, so it is granted only to:

- a request from the machine itself (loopback), or
- a request carrying `x-first-run-token: <code>`, where the code is printed in the engine log at
  first boot and stored in `first-run-claim.txt` next to the database (mode 0600).

```bash
# first boot with no account yet:
# [engine] first run — no account yet. Create the clinic owner from this machine, or send the
# signup with the header x-first-run-token: 6f1c… (also in /opt/hagz/data/first-run-claim.txt)
```

Any other request gets 403 and no clinic. Once one account exists the exception is spent for
good, and the claim row in the database records that.

A signup with an email that already has an account is refused with **409** instead of creating a
second clinic that could never be signed into (login resolves an email to its first clinic).

Health check every service:

```bash
curl -s http://127.0.0.1:3000/health   # {"status":"ok"}
curl -s http://127.0.0.1:3010/health   # {"status":"ok"}
curl -s http://127.0.0.1:3030/health   # {"status":"ok"}
```

### Pair WhatsApp once

1. Open `http://127.0.0.1:3010/qr` with the `x-internal-token` header set to
   `INTERNAL_API_TOKEN` (the endpoint answers 401 without it, by design, and it is bound to
   loopback only).
2. Scan the QR from the clinic phone: WhatsApp → Linked devices → Link a device.
3. The log shows `session status: ready`. The session lives in `WA_SESSION_DIR`; back it up or
   you will pair again.

### First sign-in

The portal is at `http://127.0.0.1:3000/portal`. The first account is created through
`POST /api/portal/auth/signup` only when `ALLOW_SELF_SERVE_SIGNUP=true`; otherwise create the
clinic and its owner with the operator token (`POST /api/clinics`). The engine seeds a default
clinic on a fresh database so booking works from the first message.

---

## 4. Backup

Back up four things, together, or a restore is not a restore:

1. the SQLite database (`DB_PATH`),
2. `.env` (the secrets),
3. `WA_SESSION_DIR` (the WhatsApp session),
4. `PHONE_MAP_FILE` if you set one.

**Never copy the `.db` file with `cp` while a service is running.** The database runs in WAL
mode: the newest writes sit in `-wal`, and a plain copy can miss them or catch a half-written
page. Use the script, which uses SQLite's own online backup:

```bash
/opt/hagz/scripts/backup.sh
```

```
database: /var/backups/hagz/hagz-2026-12-11-021500.db (118784 bytes, integrity ok, 2 clinic rows)
session + env: /var/backups/hagz/session-2026-12-11-021500.tgz
restore with: /opt/hagz/scripts/restore.sh /var/backups/hagz/hagz-2026-12-11-021500.db /var/backups/hagz/session-2026-12-11-021500.tgz
```

It is safe while the services are running (the drill wrote a row with the engine up and the
backup contained it), and it refuses to write a useless backup: it sources `.env` itself
(cron does not), and it stops with a non-zero exit when `DB_PATH` is empty, when the file is
missing, when `integrity_check` is not `ok`, when the copy is under 8 KB, or when the copy has
no clinic rows. It keeps 14 days and deletes older sets.

Two `.env` rules the scripts enforce, because cron runs them with nobody watching:

- **A value with a space must be quoted.** `CLINIC_NAME_EN=Al Noor Specialist Clinic` makes the
  shell run `Noor` as a command and the script dies with exit 127. Write
  `CLINIC_NAME_EN="Al Noor Specialist Clinic"`. The scripts check this before sourcing and name
  the line and the fix.
- **`WA_SESSION_DIR` may be relative or absolute.** A relative value is archived relative to the
  install directory; an absolute value keeps its absolute path in the archive (`tar -P`), and
  restore puts it back there. Both round-trip; nothing lands in `$HAGZ_DIR/tmp/...`.

`BACKUP_DIR` may contain spaces or a single quote (`/mnt/o'brien/hagz`); the path is passed to
`sqlite3 .backup` in the quoted form that survives it. A line break or a double quote in
`BACKUP_DIR` is refused with a clear message.

Nightly, with the output going somewhere an operator will read:

```cron
15 2 * * * /opt/hagz/scripts/backup.sh >> /var/log/hagz-backup.log 2>&1
```

Then copy `/var/backups/hagz` off the host. A backup on the same disk as the database is not a
backup.

The manual equivalent, if the script cannot run:

```bash
set -a; . /opt/hagz/.env; set +a
sqlite3 "$DB_PATH" ".backup \"/var/backups/hagz/hagz-$(date +%F-%H%M).db\""
sqlite3 /var/backups/hagz/hagz-<stamp>.db "PRAGMA integrity_check;"   # must print: ok
# WA_SESSION_DIR relative: members stay relative to /opt/hagz
tar czf /var/backups/hagz/session-<stamp>.tgz -C /opt/hagz "${WA_SESSION_DIR:-./data/wa-session}" .env
# WA_SESSION_DIR absolute: -P keeps the absolute path, and restore needs it (two commands:
# .env is relative to /opt/hagz, the session is absolute)
tar czf /var/backups/hagz/session-<stamp>.tgz -C /opt/hagz .env
tar czPf /var/backups/hagz/session-<stamp>.tgz -C / "${WA_SESSION_DIR}"
```

(`.backup` takes its target as a dot-command argument, so it is double-quoted there: that form
survives a single quote in the path. A single-quoted argument ends early and fails with a usage
error.)

## 5. Restore

```bash
# 1. stop all three services (the script refuses to run while one is up)
sudo systemctl stop hagz-engine hagz-gateway hagz-scheduler

# 2. restore the database, the session and .env in one step
/opt/hagz/scripts/restore.sh /var/backups/hagz/hagz-2026-12-11-021500.db /var/backups/hagz/session-2026-12-11-021500.tgz

# 3. start engine, then gateway, then scheduler, and check each /health
```

```
kept the previous database at /opt/hagz/data/hagz.db.before-restore-2026-12-12-031000
restored database: /opt/hagz/data/hagz.db
restored session and .env into /opt/hagz
integrity: ok
clinics: 2
appointments: 3
pending reminders: 2
next: start engine, then gateway, then scheduler, and check /health on all three
```

The script checks everything that can fail **before** it writes anything, in this order:

1. the database backup's integrity and clinic rows;
2. the session archive is readable (`gzip -t`) and its member paths are inside `WA_SESSION_DIR`
   (an absolute member outside it, or a `..` in a path, is refused) — a corrupt archive can no
   longer leave the install half restored;
3. only then does it unpack the session and `.env`, and only after that does it swap the
   database.

It keeps the old file instead of deleting it, and clears the stale `-wal`/`-shm` files. A
relative `WA_SESSION_DIR` and `.env` go back into `/opt/hagz`; an absolute `WA_SESSION_DIR` goes
back to its absolute path.

If `DB_PATH` is a symlink (a mounted disk or a Docker volume), restore writes **through** the
link to its target and leaves the link in place, so the install keeps using the same disk:

```
restored database: /mnt/data/hagz.db (DB_PATH is a symlink to it; the link is unchanged)
```

The running-service guard matches both entry styles (`services/*/src` under `tsx`,
`services/*/dist` compiled) **and** refuses when any process holds the database file open, even
one started some other way (`fuser`, falling back to `lsof`).

What the drill proved on a restored copy: clinic, customer, appointment and reminder rows were
byte-identical to the source (`md5sum` of every row matched, per table), both clinics kept their
own timezone (`Africa/Cairo`, `Asia/Riyadh`), the restored instance booted and answered
`{"status":"ok"}`, an already-sent reminder stayed sent and was never re-sent, and a reminder
that was still pending for an appointment that had already started was marked
`failure_code=appointment_elapsed` with **zero** outbound calls. A pending reminder whose
appointment was still in the future went out normally.

That last part is what makes a restore safe: the scheduler never sends a reminder for an
appointment that has already begun, so restoring an older database cannot fire a burst of
stale messages at patients.

## 6. Upgrade

```bash
# 1. backup first (section 4) — an upgrade you cannot undo is not an upgrade
#    (the backup step sources .env, so use --include=dev below: see section 2)
# 2. stop the gateway first (no new messages), then the scheduler, then the engine
# 3. replace the tree, keep .env and the data directory
unzip hagz-final-tree-<new>.zip -d /opt/hagz-new
cp /opt/hagz/.env /opt/hagz-new/.env
# 4. verify before switching
cd /opt/hagz-new && npm ci --include=dev && npm run typecheck && npm run test
# 5. switch and start engine → gateway → scheduler, then check /health on all three
```

Migrations run at boot. This upgrade removes the stock demo clinic only if it is unchanged and
has no records or accounts. If you customized the demo clinic, the upgrade keeps it even if it
has no owner account. Still take the backup: a downgrade means restoring it.

Rollback: stop the services, put the previous tree back, restore the backup if the database was
migrated, start again.

---

## 7. Logs

Each service logs to stdout; collect it with whatever supervises it.

- `docker compose logs -f engine` (or `gateway`, `scheduler`) when running under Compose.
- Under systemd: `journalctl -u hagz-engine -f`.
- Started by hand: the terminal, or `... > /var/log/hagz/engine.log 2>&1`.

What to look for:

| Line | Meaning |
| --- | --- |
| `[FATAL] refusing to start — run settings are not safe for a clinic` | settings problem; the lines below it name the key |
| `[gateway] WARNING: WA_TEST_ALLOW_ONLY ... TEST MODE` | the test allowlist is on: every other patient is dropped. Unset it |
| `[scheduler] WARNING: GATEWAY_URL is not set` | reminders are idle |
| `[scheduler] reminders: gateway rejected the shared secret (401)` | `INTERNAL_API_TOKEN` differs between the scheduler and the gateway; reminders stop until it is fixed. The line never prints the token or a patient's number |
| `[gateway] test inbound dropped: ...` | only in test mode, names the reason, never the number |
| `[gateway] WhatsApp disconnected — re-pair via GET /qr` | the session dropped; re-pair |
| `[scheduler] retention: removed N conversations ...` | the daily cleanup ran |
| `[engine] WARNING: ...` | a non-fatal settings gap, spelled out in the line |

---

## 8. Daily checks an operator can run in a minute

```bash
curl -s http://127.0.0.1:3000/health; curl -s http://127.0.0.1:3010/health; curl -s http://127.0.0.1:3030/health
set -a; . /opt/hagz/.env; set +a
sqlite3 "$DB_PATH" "SELECT status, COUNT(*) FROM reminder GROUP BY status;"
sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM reminder WHERE failure_code IS NOT NULL;"
sqlite3 "$DB_PATH" "SELECT id, failure_code, failed_at FROM reminder WHERE failure_code IS NOT NULL ORDER BY failed_at DESC LIMIT 10;"
```

`appointment_elapsed` means retrying ran out of time before the visit, not that the patient
refused. `auth_failed` means the two services disagree about `INTERNAL_API_TOKEN`. Both are
visible in the clinic dashboard's reminder line.

### When another process holds the database

The engine and the scheduler share one SQLite file. A retention delete, a `VACUUM`, a long
backup, a slow disk or an operator running `sqlite3` by hand can hold the write lock while a
patient is mid-conversation. The engine waits up to **3 s** for the lock (`busy_timeout`), and if
it is still held it answers the patient with the apology line and logs:

```
"sqliteCode":"SQLITE_BUSY" … "turn failed — answering with the apology line instead of failing the request"
```

The service stays up and every other chat keeps being served. A patient never gets a hung
request or a dead line because of it, and the message is recorded as skipped so staff see it.

### Messages the bot could not answer

If the engine cannot serve a turn — the database stayed locked past its 3 s wait, the model
failed twice, the turn queue overflowed — the patient gets the apology line and the turn is
recorded in two places:

- `skipped-turns.ndjson` beside the database, one JSON object per line, written with nothing that
  can be locked (this is what survives when the database itself is the failure), and
- the dashboard's amber "Messages the bot could not answer" banner, fed by
  `/api/portal/overview` → `skipped_turns`.

The journal holds what an operator needs to act, not the patient's record: the phone is masked to
its last four digits, the same way every log line masks it, and the message text is written only
when you set `SKIP_JOURNAL_TEXT=1` (off by default — this file is meant to be tailed and shipped).
It rotates at 1 MB (`skipped-turns.ndjson.1`), and a turn that recovers on the retry leaves **no**
line, so the line count is the number of turns that were really given up on.

A busy database is retried once before the patient is asked to resend, so a short lock costs
nobody a booking. To watch it from outside:

```bash
wc -l /opt/hagz/data/skipped-turns.ndjson            # count since install
tail -n 5 /opt/hagz/data/skipped-turns.ndjson        # what and when
```

### When staff take a chat over

The bot goes quiet while `human_takeover` is set, which is the point. Silence on WhatsApp reads as
a dead number, so the **first** message after a takeover gets one holding line — "وصلت رسالتك،
وفريق العيادة هيرد عليك هنا" — and every message after that stays silent until staff hand the
chat back. Ending the takeover resets that, so the next takeover greets once more.

## 9. Known limits of this runbook

- Every command in this runbook was executed as written on a clean install (Linux, Node 22,
  local SQLite file) and the transcript is in the drill report. Docker Compose was **not**
  run (no Docker on the machine used for the drill); the manual path above is the tested one.
- WhatsApp pairing was not completed in the drill: the gateway reached `session status: qr`
  and served `/qr` with the token, but no phone scanned the code.
- SQLite has one writer. This install is sized for one clinic per deployment, which is the
  shape the product is sold in. Multi-clinic hosting on one file is not validated.
- A reminder is a best-effort send: the gateway's acceptance is not proof the patient received
  or read it.
