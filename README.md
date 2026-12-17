# Hagz — AI Front Desk for Clinics

> **Multi-tenant by design:** every tenant-owned row carries a mandatory `clinic_id` (`NOT NULL REFERENCES clinic(id)`). Isolation is enforced per query: the portal session decides the clinic (`portalAuthMiddleware` + `clinicScope`, which refuses a `clinic_id` that is not the session's own), and the vector layer runs every statement through the tenant-guard helper, which throws when a tenant-table query has no `clinic_id` condition. Foreign keys and scoped indexes back that up at the database layer. SQLite has no row-level security, so the guard helper and the session scope are the enforcement, not the schema.

---

## What is it?

**Hagz (حجز)** is an intelligent AI receptionist and clinic management platform operating directly via WhatsApp.  
Small-to-medium clinics face constant operational bottlenecks: missed patient calls, delayed booking confirmations, lost revenue from no-shows, and manual receptionist overhead outside work hours.  
Hagz solves this with an autonomous 24/7 Arabic-speaking conversational AI assistant that books patient appointments, answers clinic and doctor FAQs, schedules automated reminder notifications, and gives the clinic team a real-time dashboard. It works in text: a voice note, photo or location pin gets a short reply asking the patient to type the request.

---

## Features

- **24/7 Smart Appointment Booking:** Conversational booking in Arabic (tested with Egyptian dialect) and English, including mixed Arabic/English messages, with 12-hour/24-hour time handling, conflict avoidance, and multi-day calendar slot search.
- **Text messages, honestly handled:** A voice note, photo, location pin or contact card gets one plain reply naming what the bot cannot open and asking for text. There is no speech-to-text in this build, and the code does not pretend otherwise (see `services/engine/src/transcription.ts`).
- **Real-Time Doctor Selection:** Supports multi-doctor clinics with specialty filtering, individual fees, and explicit doctor assignment.
- **Automated WhatsApp Reminders:** Schedules reminders (by default 24 hours and 2 hours before a visit). Sending depends on the connected WhatsApp transport.
- **Attendance & Queue Management:** Live status tracking (`scheduled` -> `arrived` / `checked_in` -> `in_consultation` -> `completed` / `no_show`) with one-click "Call Next Patient" queue progression.
- **Clinic Dashboard & Web Portal:** Responsive management interface for viewing schedules, live WhatsApp chat history, manual bookings, doctors & services configuration, and CSV/Excel exports.
- **Multi-Tenant Architecture:** Hard isolation across multiple clinics with tenant-scoped foreign keys, composite indexes, and strict application runtime guards.
- **Dual WhatsApp Connectivity:** `whatsapp-web.js` QR pairing, or the Meta Cloud API (webhook with `X-Hub-Signature-256` verification, replies and reminders sent through the Graph API).
- **Fail-Safe Reliability:** LLM calls retry on 429/5xx and fall back to a second model; if the model is unreachable the patient gets a polite message and the chat can be handed to staff (`setHumanTakeover`). (`setHumanTakeover`).

---

## Architecture

Hagz is built on a clean, decoupled 3-tier microservice architecture:

```
                  ┌──────────────────────────────────────────────┐
                  │                 WhatsApp                     │
                  │   (whatsapp-web.js or Meta Cloud API WABA)   │
                  └──────────────────────┬───────────────────────┘
                                         │ Inbound / Outbound
                                         ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Gateway Service (:3010)                                                         │
│ • Puppeteer & headless Chromium WhatsApp session                                │
│ • Anti-ban receive filters & duplicate debounce                                 │
│ • QR code rendering & pairing management                                        │
│ • Meta Cloud API webhook handler                                                │
└────────────────────────┬────────────────────────────────┬───────────────────────┘
                         │ POST /internal/event           ▲ POST /internal/send
                         ▼                                │ (Reminders/Alerts)
┌─────────────────────────────────────────────────────────┴───────────────────────┐
│ Engine Service (:3000 container / :3020 host)                                   │
│ • Natural Arabic conversational state machine                                   │
│ • OpenAI-compatible LLM inference client (Groq / LLM provider)                     │
│ • Slot calendar math, doctor scheduling & booking engine                        │
│ • Admin Web Portal & REST APIs                                                  │
└────────────────────────┬────────────────────────────────────────────────────────┘
                         │ Read / Write
                         ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Shared SQLite Database (WAL Mode: llm.db)                                 │
│ • 13 tables in `db/schema.sql`                                            │
│ • Strict clinic_id FK constraints & indexed isolation                           │
└────────────────────────▲────────────────────────────────────────────────────────┘
                         │ Poll due reminders & retention
┌────────────────────────┴────────────────────────────────────────────────────────┐
│ Scheduler Service (:3030)                                                       │
│ • node-cron daemon running minutely sweeps                                      │
│ • 24h & 2h patient reminder trigger                                             │
│ • 90-day GDPR/retention automated pruning                                        │
└─────────────────────────────────────────────────────────────────────────────────┘
```

---

## Tech Stack

| Component | Technology | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **Runtime** | Node.js | `>=22.0.0` (ESM) | Core JavaScript execution engine |
| **Language** | TypeScript | `^5.6.0` | Type-safe development with strict config |
| **Web Framework** | Express | `^4.19.2` | REST API routing and middleware |
| **Database** | SQLite via `better-sqlite3` | `^11.0.0` | High-performance synchronous embedded DB with WAL mode |
| **Validation** | Zod | `^3.23.8` | Runtime request validation and LLM response contracts |
| **WhatsApp Transport** | `whatsapp-web.js` | `^1.26.0` | Web client automation for phone number connectivity |
| **Browser Runtime** | Puppeteer & Chrome | `^23.0.0` (Chrome 131) | Headless browser execution environment |
| **Logging** | Pino | `^9.0.0` | High-throughput structured JSON logging |
| **Job Scheduling** | `node-cron` | `^3.0.3` | Scheduled background task execution |
| **LLM Inference** | OpenAI / Groq / LLM provider | HTTP REST | Groq (gpt-oss-120b) or Gemini (3.5-flash-lite) chat completions |
| **Containerization** | Docker & Docker Compose | Compose v2 | Multi-container microservice orchestration |

---

## Quick Start (Docker)

The fastest and recommended way to run Hagz in production or staging:

### 1. Clone & Configure Environment
```bash
git clone <repo-url> hagz
cd hagz
cp .env.example .env
```
Edit `.env` and provide your LLM credentials (Groq shown; set `LLM_PROVIDER=gemini` for Gemini):
```env
LLM_PROVIDER=groq
LLM_API_KEY=your_api_key_here
INTERNAL_API_TOKEN=output_of_openssl_rand_hex_32
MEDIA_SIGNING_KEY=output_of_openssl_rand_hex_32
```

### 2. Launch Services
```bash
docker compose up -d --build
```

### 3. Verify Health
```bash
curl http://localhost:3020/health    # Engine health
curl http://localhost:3010/health    # Gateway health
curl http://localhost:3030/health    # Scheduler health
```

### 4. Connect WhatsApp
Sign in to the portal and open **ربط واتساب / Channels**: the pairing QR is shown there and
refreshes itself. Scan it with WhatsApp on your phone (Linked Devices). Once connected, the bot is
immediately active.

The gateway's raw `/qr` route is internal-only (it needs the `x-internal-token` header), so a
browser opening `http://localhost:3010/qr` answers 401 by design.

---

## Manual Setup (Without Docker)

> **Note:** Requires Linux / macOS or a Windows environment with Visual Studio C++ build tools installed for `better-sqlite3` native compilation, plus `sqlite3` on the host for the backup and restore commands in [OPERATIONS.md](OPERATIONS.md).

**Before you install, two things about what this build depends on:**

- **The LLM key has to be a paid key with a daily request allowance you have checked.** A free tier
  runs out mid-day, and from that moment every patient gets the apology line until the allowance
  resets. Budget at least a few hundred requests a day per clinic, more if the clinic is busy, and
  watch the provider's usage page for the first week. The engine retries once and then apologises
  rather than inventing an answer, so an exhausted key is a service outage with a polite face.
- **The WhatsApp side is `whatsapp-web.js`, an unofficial client.** It drives WhatsApp Web through
  a headless browser, so a number can be logged out or blocked by WhatsApp for using it, at any
  time and without notice. Messages that arrive while the gateway is down are **not** replayed:
  they are gone. Meta's official **Cloud API** is the durable path (the code already speaks it —
  see `WHATSAPP_TRANSPORT` in `.env.example` and OPERATIONS.md); whatsapp-web.js is what makes a
  single-clinic install possible without a Meta app review. Read that trade before you promise a
  clinic anything.

```bash
# 1. Install dependencies; the install also builds the shared contracts package
#    (--include=dev matters: if you have already sourced .env, NODE_ENV=production is exported and
#    plain `npm ci` silently skips the TypeScript toolchain. See OPERATIONS.md section 2.)
npm ci --include=dev

# 2. Configure environment (fill in INTERNAL_API_TOKEN, PORTAL_SESSION_SECRET, LLM_API_KEY)
cp .env.example .env

# 3. Run typecheck
npm run typecheck

# 4. Run the test suites before trusting the install
npm test

# 5. Start all services concurrently (development only)
npm run dev
```

For a clinic install — required settings, the boot gate, backup, restore, upgrade, logs — read
[OPERATIONS.md](OPERATIONS.md). Each service refuses to start when its settings are unsafe
(missing shared secret, a test allowlist left set in production) instead of running degraded.

---

## Environment Variables

| Variable | Description | Required? | Default / Example |
| :--- | :--- | :--- | :--- |
| `LLM_PROVIDER` | `groq` (default), `gemini`, or `custom` | No | `groq` |
| `LLM_BASE_URL` | Override the provider base URL (required for `custom`) | No | provider default |
| `LLM_MODEL` / `LLM_FALLBACK_MODEL` | Override primary / fallback model | No | provider default |
| `INTERNAL_API_TOKEN` | Shared secret for service-to-service calls | **Yes** (every environment) | `openssl rand -hex 32` |
| `GATEWAY_CLINIC_ID` | Which clinic the WhatsApp gateway serves. The gateway refuses to start without it: guessing would answer another clinic's patients with the first clinic's doctors and hours | **Yes** (gateway) | the clinic id shown in the portal (Settings) |
| `ALLOW_SELF_SERVE_SIGNUP` | Opens clinic creation (`POST /api/clinics`, `POST /api/portal/clinic/onboard`, `POST /api/portal/auth/signup`) to signed-in users and the public signup form. Off: creating a clinic needs the operator credential | No | `false` |
| `CLINIC_NAME_EN` / `CLINIC_ADDRESS_EN` | English name and address used in English replies | Recommended | `Al Noor Clinic` |
| `LLM_API_KEY` | API key for LLM completions | **Yes** | `gsk_...` |
| `MEDIA_SIGNING_KEY` | Secret key (min 32 chars) for media HMAC URLs | **Yes** (Prod) | `openssl rand -hex 32` |
| `CLINIC_TZ` | Clinic IANA timezone for calendar scheduling | No | `Africa/Cairo` |
| `ENGINE_PORT` | Engine internal container port | No | `3000` (Host binds `3020`) |
| `GATEWAY_PORT` | Gateway port | No | `3010` |
| `SCHEDULER_PORT` | Scheduler port | No | `3030` |
| `ENGINE_URL` | Engine URL for gateway inbound message events | No | `http://engine:3000` |
| `GATEWAY_URL` | Gateway URL for scheduler reminder dispatches | No | `http://gateway:3010` |
| `DB_PATH` | Path to persistent SQLite database file | No | `/app/db-data/llm.db` |
| `WA_SESSION_DIR` | Directory for persistent WhatsApp session data | No | `/app/data/wa-session` |
| `LOG_LEVEL` | Pino log verbosity (`info`, `debug`, `warn`) | No | `info` |
| `JWT_SECRET` | HMAC secret for portal authentication | **Yes** (Prod) | Random 32+ character string |

### Creating a clinic

Creating a clinic is an operator action, not something a clinic user can do, and it needs the
shared internal token rather than a portal login:

```bash
curl -X POST http://localhost:3020/api/clinics \
  -H "x-internal-token: $INTERNAL_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"عيادة النور","phone":"+20227355555","address":"١٢ شارع الجيش، القاهرة"}'
```

`ALLOW_SELF_SERVE_SIGNUP=true` opens the same routes to signed-in users instead, along with the
public signup form (`POST /api/portal/auth/signup`), which creates a clinic and its owner in one
step. It is off by default because the project ships without billing, email verification or abuse
handling; turn it on when your deployment adds them.

One exception, so a fresh install always has a way in: while the database has no account at all,
the first signup through the portal is accepted even with the flag off. Every signup after that
needs the flag or an operator.
| `META_APP_ID` | Meta App ID (for Cloud API mode) | Optional | Meta App ID |
| `META_APP_SECRET` | Signs webhook bodies; the webhook rejects every request without it | **Yes** (Cloud API) | Meta App Secret |
| `WHATSAPP_TRANSPORT` | Set `cloud` to send via the Graph API | Cloud API | `cloud` |
| `META_ACCESS_TOKEN` / `META_PHONE_NUMBER_ID` | Graph API credentials for outbound messages | Cloud API | system-user token / number id |
| `META_WEBHOOK_VERIFY_TOKEN` | Verification token for Meta webhook setup | Optional | Secure random token |

---

## Connecting WhatsApp

### Option A: Headless QR Code Pairing (`whatsapp-web.js`)
1. Ensure the gateway service is running.
2. Navigate to `http://localhost:3010/qr` in your browser.
3. Open WhatsApp on your phone -> **Settings** -> **Linked Devices** -> **Link a Device**.
4. Scan the QR code. The session is saved to the persistent volume `wa-session` and remains active across restarts.

### Option B: Meta WhatsApp Cloud API (Official WABA)
1. Set up a Meta Developer App with WhatsApp product enabled.
2. Configure webhook URL pointing to your public HTTPS endpoint: `https://your-domain.com/webhook`.
3. Set the verify token matching `META_WEBHOOK_VERIFY_TOKEN` in `.env`.
4. Set `META_APP_SECRET`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID` and `WHATSAPP_TRANSPORT=cloud`.
5. Subscribe to the `messages` webhook field.

The webhook verifies `X-Hub-Signature-256` over the raw body and answers 401 on a bad signature (503 if `META_APP_SECRET` is unset). See `INTEGRATION.md` and `SECURITY.md`.

---

## Admin Portal

- **URL:** `http://localhost:3020/portal`
- **Features Available:**
  - **Overview:** Daily appointment counts, confirmed vs pending stats, upcoming patient queue.
  - **Appointments:** Calendar list, filter by doctor, filter by date, manual booking modal.
  - **Live Chat / Inbox:** View patient conversations, take over the conversation manually.
  - **Clinic & Doctors Settings:** Edit working hours, slot durations, doctor rosters, and service price lists.
  - **CSV / Excel Export:** One-click download of all patient appointment records.

---

## Testing

Each workspace has its own `npm test` (`services/engine`, `services/gateway`, `services/scheduler`, `services/shared`). `scripts/live-scenarios.ts` replays scripted patient conversations (Arabic, English, mixed) against a real LLM and prints the transcripts; it needs `LLM_API_KEY` and is not part of CI.


```bash
# Type check all 4 workspaces
npm run typecheck

# Run cross-tenant isolation and security tests
npm run test:cross-tenant

# Run full test suite across workspaces (inside Docker or Linux runtime)
npm run test
```

---

## Patient Data & Privacy / بيانات المرضى والخصوصية

**English.** Patient data stays on the clinic's own server. Everything the bot knows lives in one
SQLite file (`DB_PATH`) that the clinic controls: the patient's phone number, their name if they
gave it, their language, their appointments, the clinic's own FAQ and prices, and the conversation
state the bot keeps so it remembers what was said. There is no vendor backend holding a copy.
The only thing that leaves the server is what is needed to write a reply: the text of the
conversation plus the clinic's own schedule, prices and FAQ are sent to the AI provider configured
in `LLM_BASE_URL` / `LLM_API_KEY` (Google Gemini by default; any OpenAI-compatible provider, such
as Groq, works). Phone numbers and email addresses are replaced with placeholders before every
call, so the provider never receives the patient's number. What is deleted, and when: the scheduler
removes conversation state, uploaded media and vector rows older than `CONVERSATION_RETENTION_DAYS`
(default 90 days) at boot and every day at 03:00. Appointments, reminders and the audit log stay,
because they are the clinic's own business record and hold no conversation text.

**بالعربي.** بيانات المرضى بتفضل على سيرفر العيادة نفسه. كل اللي البوت يعرفه موجود في ملف SQLite
واحد (`DB_PATH`) تحت تحكم العيادة: رقم تليفون المريض، واسمه لو كتبه، ولغته، ومواعيده، والأسئلة
الشائعة وأسعار العيادة، وحالة المحادثة اللي البوت بيحتفظ بيها علشان يفتكر الكلام. مفيش سيرفر بتاعنا
بيحتفظ بنسخة. اللي بيخرج من السيرفر هو اللي محتاجينه علشان نكتب الرد بس: نص المحادثة ومعاه جدول
العيادة وأسعارها وأسئلتها الشائعة بيتبعتوا لمزوّد الذكاء الاصطناعي المضبوط في `LLM_BASE_URL` /
`LLM_API_KEY` (جوجل جيميني افتراضيًا، وأي مزوّد متوافق مع OpenAI زي Groq يشتغل). أرقام التليفونات
والإيميلات بتتبدل برموز بديلة قبل كل نداء، يعني المزوّد مش بيشوف رقم المريض. واللي بيتمسح وامتى:
المجدول (scheduler) بيمسح حالة المحادثات والملفات المرفوعة والـ vectors الأقدم من
`CONVERSATION_RETENTION_DAYS` (افتراضي 90 يوم) عند التشغيل وكل يوم الساعة 3 الفجر. المواعيد
والتذكيرات وسجل العمليات بتفضل، لأنها سجل العيادة نفسه ومفيهاش نص محادثة.

## Deployment (VPS + Nginx + SSL)

Recommended specs: Ubuntu 22.04 LTS / 24.04 LTS, 2 vCPUs, 2GB–4GB RAM, Docker + Docker Compose.

### Nginx Reverse Proxy Configuration Example:
```nginx
server {
    server_name clinic.yourdomain.com;

    # Service-to-service calls only. Never reachable from the internet, even if the shared
    # token is missing or misconfigured (security review M1).
    location /internal/ {
        deny all;
    }

    location / {
        proxy_pass http://127.0.0.1:3020;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 2m;
    }

    listen 443 ssl;
    ssl_certificate /etc/letsencrypt/live/clinic.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/clinic.yourdomain.com/privkey.pem;
}
```

---

## Per-Clinic and Per-Doctor Configuration

Every booking rule lives in the database and is applied by the engine, not by the prompt, so a
small model cannot invent a slot the clinic does not have.

Clinic (`clinics` table, editable from the portal settings screen or `PATCH /api/clinic`):

| Field | Meaning |
| --- | --- |
| `working_hours` | `{ "sat": [["09:00","14:00"]], ... }` weekly opening hours; a missing day is closed |
| `slot_minutes` | default slot length in minutes |
| `breaks` | `[{ "start": "13:00", "end": "13:30", "day": null }]` clinic-wide breaks (day `null` = every open day) |
| `holidays` | `[{ "date": "2026-12-12", "reason": "إجازة رسمية" }]` one-off closures |
| `min_lead_minutes` | same-day cutoff: no slot starting sooner than this many minutes from now |
| `booking_horizon_days` | how far ahead patients may book; `0` means no limit |
| `tz` | IANA timezone (`Africa/Cairo`, `Asia/Riyadh`); all slot math and DST gaps use it |
| `reminder_leads` | hours before the appointment for reminder messages |

Doctor (`doctors` table, same settings screen): `working_hours`, `days_off`, `slot_minutes` and
`breaks` override the clinic for that doctor only. A doctor on a day off never receives a slot,
even when the clinic is open.

Resulting behaviour in a real conversation: closed days answer with the reason and the next open
day, a doctor's day off offers that doctor's next available day, breaks are removed from the slot
list, and a time the model invents is rewritten to the clinic's real nearest openings.

Multi-clinic isolation: each inbound message carries its clinic id (`clinic_id` on
`message.created`; `GATEWAY_CLINIC_ID` for the WhatsApp Web gateway, the phone-number id for Meta
Cloud API). Sessions, conversation state, appointments, customers and dashboard routes are all
scoped by that id, so two clinics never share a patient thread or a booking.

---

## Supported Deployment Shape and Load / شكل التشغيل المدعوم والتحمّل

**The supported shape is one engine process with one SQLite file, plus one gateway container per
clinic phone number.** That is the shape everything was measured in. Anything beyond it is
unverified, and this section says where it stops.

What was actually measured (`npx tsx scripts/live-concurrency.ts`, Node 20, better-sqlite3, WAL):

| Scenario | Result |
| --- | --- |
| 8 patients book the same slot in one clinic, fired at once | 1 booked, 7 clean "slot taken" answers, 0 errors |
| 3 clinics × 10 patients booking in the same instant | 15 booked (5 slots per clinic), 15 conflicts, 0 cross-clinic interference |
| 45 distinct bookings across 3 clinics, back to back | 45 booked, 0 conflicts, 0 errors |
| 300 distinct bookings in one process | 300 booked in 21 ms, 0 errors |
| 3 separate OS processes writing to the same SQLite file, 45 writes | 45 succeeded, no `SQLITE_BUSY` in this test |

Why it holds: SQLite allows one writer at a time, and the engine serialises every write. Node runs
the engine on a single thread, and each booking is a `BEGIN IMMEDIATE` block that checks the slot
and inserts inside the same transaction, so two patients cannot both win the same slot. The 300
booking run is a database-layer number: it says nothing about how fast a patient gets an answer,
because each patient turn also waits on the model provider (usually 1–4 seconds).

Where it stops, plainly:

- **One engine process, not several.** Do not run two engine replicas behind a load balancer
  against the same database. Conversation sessions, human-takeover flags and pending handovers are
  held in process memory with a database copy behind them; two processes would each keep their own
  view, and a patient could be answered twice or a staff takeover could be ignored by the other
  process. Horizontal scaling needs Postgres plus a shared session store first. That work is not
  done.
- **One SQLite file is a single writer.** A burst of bookings is fine (300 writes took 21 ms), but
  a long-running report or a backup copy that holds a write lock will stall new bookings until it
  finishes. Copy the database with `sqlite3 hagz.db ".backup copy.db"`, never by copying the file
  while the engine is writing.
- **One gateway container per WhatsApp number.** See limitation 4.
- **The provider is the real bottleneck.** On a Gemini free-tier key the audit saw a 429 roughly
  once every ten turns at 6 seconds per turn; a paid key removes that. Each clinic's own traffic is
  small (a few conversations an hour), so a single process is not the limit for a normal clinic.
- **No multi-server, no queue, no worker pool.** There is no job queue: reminders and the retention
  purge run inside the scheduler service on a timer in the same deployment.

باختصار لصاحب العيادة: النظام مصمم يشتغل على سيرفر واحد. عملية واحدة للمحرك (engine) وقاعدة بيانات
SQLite واحدة، ومعاها جيت واي واحد لكل رقم واتساب. في هذا الشكل بالظبط تم القياس: ٨ مرضى على نفس
الميعاد في نفس اللحظة = حجز واحد بس والباقي رسالة «الميعاد ده اتحجز»، و٣ عيادات بتحجز في نفس اللحظة
من غير أي تعارض بينهم، و٣٠٠ حجز ورا بعض في ٢١ مللي ثانية بدون أي خطأ.

الحدود بصراحة: ممنوع تشغيل نسختين من المحرك على نفس قاعدة البيانات، لأن جلسات المحادثة وعلامة
«موظف بيتكلم» موجودة في ذاكرة العملية ومعاها نسخة في قاعدة البيانات؛ نسختين معناهم رد مكرر على
المريض أو تجاهل للموظف. التوسع الأفقي محتاج Postgres ومخزن جلسات مشترك، وده لسه مش معمول. كذلك
ممنوع تنسخ ملف قاعدة البيانات أثناء الشغل، استخدم أمر `.backup`. ومهما كان السيرفر سريع، سرعة رد
البوت محكومة بمزود الموديل (من ثانية لأربع ثواني في الرد العادي).

In one sentence for a buyer: Hagz is a single-server product. One VPS with Docker Compose runs one
engine, one gateway per phone number and one portal; it handles a clinic's real load with room to
spare, and it is not a horizontally scaled multi-tenant SaaS platform until the session store and
the database are moved off SQLite.

---

## Known Limitations

We adhere to rigorous technical honesty. The following are verified boundaries of the current implementation:

1. **Third-Party WhatsApp Library:** `whatsapp-web.js` emulates the WhatsApp Web protocol. It is not an official Meta product and carries inherent risk of temporary or permanent phone number bans if used for mass marketing or spam.
2. **Browser transport reminders are best-effort:** They are most reliable when the patient has already messaged the clinic and the linked session can resolve the chat. A number may be registered on WhatsApp but still lack a usable chat or LID mapping. Do not promise reminders to patients who have never contacted the clinic over this transport. Browser reminders are free-form, not Meta template sends.
3. **Reminder failure and retries:** A confirmed unregistered international recipient, a rejected request, or a gateway 401 (wrong shared secret) fails immediately, and the 401 is logged loudly without printing the token or the patient's details. Other send errors retry on a widening ladder - 2, 5, 10 minutes, then every 30 minutes - and keep retrying until the appointment's own start time; nothing is sent at or after that instant, and the row then records `appointment_elapsed` rather than claiming the patient refused. Terminal failures are counted in the clinic dashboard and store `failed_at` and `failure_code`; `sent_at` remains empty. A successful gateway response is acceptance, not proof the patient received or read the message.
4. **Meta Cloud API 24h Template Window:** Outbound reminder messages sent via Meta Cloud API outside the 24-hour customer service window require pre-approved Meta Message Templates.
3. **Cloud API Public Webhook Requirement:** The Meta Cloud API webhook requires a publicly accessible HTTPS URL with a valid SSL certificate; it cannot receive inbound messages on local private IP addresses without a tunnel.
4. **Single Session Per Gateway Container:** The `whatsapp-web.js` gateway manages one active WhatsApp Web session per container instance. Operating multiple clinic phone numbers on WhatsApp Web requires multiple gateway containers or migrating to Meta Cloud API. A pairing-code request that WhatsApp never answers gives up after 25 seconds and frees the endpoint, so one hung client cannot block pairing for good.
5. **Calendar Bounds:** Clinic opening hours (`working_hours`), slot interval (`slot_minutes`), holidays (`holidays`), daily breaks (`breaks`), same-day cutoff (`min_lead_minutes`) and booking horizon (`booking_horizon_days`) are set per clinic; each doctor can override hours, days off, slot length and breaks. Capacity is one patient per doctor per slot: the engine has no room/chair model, so two doctors can run in parallel but a single doctor cannot be double-booked.
6. **Platform-Dependent Native SQLite Tests:** Complete test suites requiring native `better-sqlite3` bindings run in Docker/Linux. On Windows hosts lacking C++ compilation tools, unit tests are validated via strict typechecking.
7. **External LLM Dependency:** Hagz does not run local LLM inference models on-device; it requires an active HTTP connection to an OpenAI-compatible API endpoint (Groq, LLM provider, OpenAI, or self-hosted vLLM).
8. **Portal Session Authentication:** Portal security enforces cryptographic HMAC-SHA256 session tokens with tenant-scoped route middleware and constant-time verification.

9. **English quality depends on clinic data:** set `CLINIC_NAME_EN` and `CLINIC_ADDRESS_EN` (and English doctor/service names where possible). Without them the model transliterates the Arabic text.
10. **LLM free tiers rate-limit:** Gemini free tier allows about 15 requests/min and Groq about 8,000 tokens/min; use a paid key for real traffic.
11. **Single process only:** sessions, takeover flags and handovers live in process memory, so two engine replicas must not share one database. See "Supported Deployment Shape and Load".
12. **Arabic-only clinic name in English replies:** without `CLINIC_NAME_EN` the engine says "the clinic" rather than printing Arabic script inside an English sentence; doctor names are still the clinic's own text.

---

## License

Proprietary Commercial Software. All rights reserved.  
Refer to [`LICENSE`](LICENSE) and [`NOTICE.md`](NOTICE.md) for licensing terms and third-party open-source attributions.