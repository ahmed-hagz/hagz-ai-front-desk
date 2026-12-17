# Hagz System Architecture & Technical Specifications

> **System Overview:** Hagz (`ai-front-desk`) is a microservices-based AI receptionist and appointment orchestration platform designed for multi-tenant clinics communicating over WhatsApp.

---

## 1. Microservices Topography

The system is decomposed into three autonomous services connected over internal loopback HTTP and a shared relational SQLite data store in WAL mode:

```mermaid
graph TD
    User([Patient / Clinic Staff]) -->|WhatsApp Messages| Gateway[Gateway Service :3010]
    Gateway -->|POST /internal/event| Engine[Engine Service :3000 / :3020]
    Engine -->|LLM Chat Completions| LLM[LLM provider / Groq AI API]
    Engine -->|Read / Write| DB[(Shared SQLite DB: WAL Mode)]
    Scheduler[Scheduler Service :3030] -->|Minutely Polling| DB
    Scheduler -->|POST /internal/send| Gateway
    Admin([Clinic Doctor / Receptionist]) -->|Web Portal /portal| Engine
```

### Microservice Roles & Interfaces

| Service | Container Port | Host Port | Primary Responsibilities |
| :--- | :--- | :--- | :--- |
| **Gateway** (`@ai-front-desk/gateway`) | `3010` | `127.0.0.1:3010` | • Headless WhatsApp Web management (`whatsapp-web.js` + Puppeteer)<br>• QR pairing endpoint (`/qr`, `/qr.json`, `/qrcode.min.js`)<br>• Meta Cloud API webhook handler (`/webhook`)<br>• Message deduplication, history sync filtering, anti-ban debouncing<br>• Outbound message dispatcher (`POST /internal/send`) |
| **Engine** (`@ai-front-desk/engine`) | `3000` | `127.0.0.1:3020` | • Conversational state machine & prompt orchestration<br>• Multi-turn slot negotiation, doctor selection, conflict checking<br>• Administrative Web Portal (`/portal`) & management APIs<br>• Central business logic & SQLite transactional writes |
| **Scheduler** (`@ai-front-desk/scheduler`) | `3030` | `127.0.0.1:3030` | • Minutely cron job runner (`node-cron`)<br>• 24h & 2h patient reminder sweep & dispatch<br>• 90-day retention pruning for privacy compliance<br>• Periodic clinic health monitoring |

---

## 2. Inbound & Outbound Data Flow

### Inbound Patient Message Flow
```mermaid
sequenceDiagram
    autonumber
    actor Patient
    participant GW as Gateway (:3010)
    participant ENG as Engine (:3000)
    participant LLM as Upstream LLM (Groq)
    participant DB as SQLite DB

    Patient->>GW: WhatsApp Message (Text or Voice)
    GW->>GW: receiveFilter (Deduplicate, ignore groups, check fromMe)
    alt Voice note, image, location or contact card
        GW->>ENG: POST /internal/event { isMedia: true, kind }
        ENG-->>GW: "I can't open that kind of message, please type your request"
    else Text Message
        GW->>ENG: POST /internal/event { phone, body }
    end
    ENG->>DB: Fetch Clinic Context, Working Hours & Active State
    ENG->>LLM: askLLM(prompt, conversationHistory)
    LLM-->>ENG: JSON Reply { action, reply, proposedSlot, doctor }
    ENG->>ENG: Zod Schema Validation (omniRouteReplySchema)
    alt Booking Confirmed
        ENG->>DB: commitBooking() with immediate transaction & conflict lock
        ENG->>DB: scheduleReminders() (24h, 2h)
    end
    ENG-->>GW: HTTP 200 { reply: "تم تأكيد موعدك..." }
    GW->>Patient: WhatsApp Response Message
```

---

## 3. Appointment Lifecycle State Machine

Appointments transition through explicit operational and attendance states:

```mermaid
stateDiagram-v2
    [*] --> pending: Patient Requests Slot
    pending --> confirmed: Slot Validated & Confirmed
    pending --> cancelled: Expired / Conflicted

    confirmed --> arrived: Patient Checks In / Arrived
    confirmed --> no_show: 2h Passed Without Arrival
    confirmed --> cancelled: Patient Cancels Via WhatsApp

    arrived --> in_consultation: Doctor Calls Patient ("Call Next")
    in_consultation --> completed: Consultation Finished
    completed --> [*]
    no_show --> [*]
    cancelled --> [*]
```

### Attendance Tracking
- `scheduled`: Default initial state upon confirmed booking.
- `arrived`: Patient confirmed physical arrival at the clinic.
- `in_consultation`: Doctor initiated examination.
- `completed`: Medical appointment concluded.
- `no_show`: Patient failed to appear for their reserved slot.

---

## 4. Multi-Tenant Database Architecture

The system utilizes SQLite with Write-Ahead Logging (`WAL`) mode, storing data in a single shared file (`llm.db`) partitioned by `clinic_id`.

```mermaid
erDiagram
    CLINIC ||--o{ CUSTOMER : owns
    CLINIC ||--o{ APPOINTMENT : owns
    CLINIC ||--o{ REMINDER : owns
    CLINIC ||--o{ CONVERSATION_STATE : owns
    CLINIC ||--o{ KNOWLEDGE_BASE : owns
    CLINIC ||--o{ AUDIT_LOG : owns
    CLINIC ||--o{ CLINIC_WHATSAPP_ACCOUNT : owns
    CLINIC ||--o{ USER : employs
    CLINIC ||--o{ SUBSCRIPTION : bills
    CLINIC ||--o{ MEDIA_FILE : stores
    CLINIC ||--o{ VECTOR_EMBEDDING : indexes
    CLINIC ||--o{ JOB : schedules

    CUSTOMER ||--o{ APPOINTMENT : books
    APPOINTMENT ||--o{ REMINDER : triggers
    APPOINTMENT ||--o{ AUDIT_LOG : tracks
```

### 13 Core Relational Tables
1. **`clinic`**: Tenant root entity (slug, name, address, working hours JSON, doctor roster JSON, price list JSON).
2. **`customer`**: Patient registry scoped by clinic (`UNIQUE(clinic_id, phone)`).
3. **`appointment`**: Reserved time slots with doctor assignment, bounds (`start_at`, `end_at`), and attendance status.
4. **`knowledge_base`**: Structured clinic FAQ items for conversational retrieval.
5. **`conversation_state`**: State machine context per customer phone number.
6. **`reminder`**: Automated notification schedule (trigger timestamps, delivery status).
7. **`audit_log`**: Immutable audit trail of clinical actions (`booking`, `cancel`, `attendance_update`, `no_show`).
8. **`clinic_whatsapp_account`**: Meta Cloud API phone number mapping (`phone_number_id`, `waba_id`).
9. **`user`**: Staff and administrative accounts for dashboard access.
10. **`subscription`**: SaaS licensing and billing tier records.
11. **`media_file`**: Signed medical attachments and voice note references.
12. **`vector_embedding`**: Text chunk embeddings for domain-specific RAG lookups.
13. **`job`**: Asynchronous background queue tasks.

---

## 5. Multi-Tenant Isolation & Security System

Tenant isolation operates on a dual-layer defense model:

### 1. Database-Level Isolation (Data Layer)
- Every tenant table enforces `clinic_id NOT NULL REFERENCES clinic(id)`.
- Composite unique constraints guarantee patient isolation:  
  `CREATE UNIQUE INDEX idx_customer_phone_per_clinic ON customer (clinic_id, phone);`
- Overlap conflict validation strictly scopes by tenant:  
  `SELECT countConflicts(clinicId, startAt, endAt)` prevents cross-tenant calendar locking.

### 2. Application-Level Runtime Guards
- `requiresClinicId(sql)`: Fail-closed SQL inspector that verifies every query targeting tenant tables includes `clinic_id`.
- `assertTenantBackedRow(table, row)`: Schema guard verifying runtime entities contain a valid non-empty `clinic_id` prior to database execution.
- Automated Cross-Tenant Test Suite (`tests/cross-tenant/*.test.ts`) verifies that clinic A cannot view, query, or mutate clinic B data under any circumstances.

---

## 6. AI Conversational Engine (`llm.ts`)

The AI engine interfaces with any OpenAI-compatible completions API using strict structured output protocols:

- **Egyptian & Gulf Dialect System Prompt:** Enforces courteous Arabic clinical terminology, 12-hour/24-hour time comprehension, and professional medical boundary guidelines.
- **Strict JSON Contract:** Upstream models are instructed to respond solely with valid JSON conforming to `omniRouteReplySchema`:
  ```json
  {
    "action": "propose | confirm | clarify | escalate",
    "reply": "نص الرد باللغة العربية للعميل",
    "proposedSlot": { "startAt": "2026-10-10T18:00:00", "endAt": "2026-10-10T18:30:00" },
    "doctor": "د. أحمد",
    "confidence": 0.95
  }
  ```
- **Zod Validation & Fallback:** All incoming LLM responses are parsed with Zod. If a response is malformed, truncated, or low-confidence, the engine gracefully downgrades to a deterministic Arabic fallback message and preserves the conversation state.

---

## 7. Architectural Decisions & Trade-Offs

### 1. SQLite (WAL Mode) vs PostgreSQL
- **Decision:** SQLite with Write-Ahead Logging (`better-sqlite3`).
- **Rationale:** 
  - Zero external database daemon dependencies; simplifies deployment to a single container or low-cost VPS.
  - WAL mode enables infinite concurrent readers alongside synchronous transactional writers.
  - Single-file database (`llm.db`) enables instantaneous snapshots, automated file backups, and straightforward disaster recovery.
  - **Upgrade Path:** Clean repository abstraction layer in `services/engine/src/db/` allows migrating queries to PostgreSQL with minimal surface changes when scaling beyond 10,000 clinics.

### 2. Dual WhatsApp Connectivity (`whatsapp-web.js` vs Meta Cloud API)
- **Decision:** Primary transport via `whatsapp-web.js` with integrated Meta Cloud API webhook adapter.
- **Rationale:**
  - `whatsapp-web.js` allows immediate onboarding for independent clinics without requiring business verification, credit cards, or Meta Developer approvals.
  - Official Meta Cloud API is implemented in `services/gateway/src/index.ts` to provide an enterprise-grade migration path for clinics demanding verified official green badges and SLA guarantees.

### 3. Microservice Decoupling
- **Decision:** 3 discrete services (`gateway`, `engine`, `scheduler`) rather than a monolith.
- **Rationale:**
  - **Fault Isolation:** Headless Chromium browser automation (`puppeteer`) is memory-intensive; isolating it in the Gateway ensures browser crashes never disrupt core booking logic or the Admin Portal.
  - **Resource Optimization:** The Engine remains ultra-lean and responsive for HTTP traffic, while the Scheduler executes background timer sweeps independently.

### 4. Bilingual Localization Strategy (Direct Template Ternary vs External i18n Dictionary)
- **Decision:** Direct inline conditional strings (`${isAr ? "عربي" : "English"}`) within server-rendered HTML templates and API endpoints, rather than a heavy JSON translation catalog (`next-intl` / `i18next`).
- **Rationale:**
  - **Zero Runtime Overhead & Maximum Speed:** Eliminates JSON parsing, key-lookup abstractions, bundle bloat, and runtime hydration lags for server-side template literals.
  - **Colocation & Maintainability:** UI copy is colocated directly beside structure and Tailwind logical classes, making bilingual template edits straightforward and eliminating missing translation key runtime exceptions.
  - **Product Scope:** The system specifically targets Arabic (Egyptian/Gulf) and English clinical administration. The two-language constraint makes inline conditionals optimal, predictable, and robust against regressions.
  - **Scalability & Upgrade Path:** If multi-language expansion (e.g., French, Turkish) is ever required in future phases, strings can be systematically extracted to an external dictionary structure (`locales/{lang}.json`) without architectural rework of the underlying portal or API layers.
