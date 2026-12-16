# Reads sweep — every GET route in the engine and portal API

The mutating routes were swept in `TENANT-SWEEP.md`. Two of today's leaks were reads (reminders by
appointment id, clinics by email), so this is the same finite treatment for every route that returns
data. For each one: where the clinic comes from, whether the row lookup carries it, whether any
identifier in the path or query string is trusted from the client, and the test that proves the
session wins.

Legend for "clinic": **session** = the signed-in portal user (`clinicScope(req)`, which ignores a
`clinic_id` query/body for anyone who is not a platform admin and refuses a mismatch with a 403),
**operator** = the shared internal token, **none** = no tenant data on the route.

| # | Route | Clinic | Lookup carries clinic | Client-trusted identifier | Proof | Verdict |
|---|-------|--------|-----------------------|---------------------------|-------|---------|
| 1 | GET `/health` | none | n/a | none | `health.test.ts` | ok |
| 2 | GET `/api/conversations/active` | session | yes (`conversation_state.clinic_id`, customer join) | none | `portal-records.test.ts` "tenant rotation: clinic B's owner cannot reach any of clinic A's records" | ok |
| 3 | GET `/api/conversations/:phone/messages` | session | yes (`getSession(clinicId, phone)`) | path `phone` | `portal-records.test.ts` "handover queue ... for a number both clinics share"; `cross-tenant/human-takeover.test.ts` | ok |
| 4 | GET `/api/conversations/:phone` | session | yes (session + `getConversationState(phone, clinicId)`) | path `phone` | same as #3 | ok |
| 5 | GET `/api/appointments/export.csv` | session | yes (`WHERE clinic_id = ?`) | none | "tenant rotation: ... records" | ok |
| 6 | GET `/api/portal/appointments/export.csv` | session | yes (same handler as #5) | none | same as #5 | ok |
| 7 | GET `/api/clinic/settings` | session | yes (`getClinicById(clinicScope)`) | none | "tenant rotation: ... records" | ok |
| 8 | GET `/api/portal/clinic/settings` | session | yes (same handler as #7) | none | same as #7 | ok |
| 9 | GET `/dashboard` | session | yes for the page data; **the clinic switcher was every tenant** | none | "tenant rotation: the dashboard switcher lists only the caller's own clinics" | **fixed** (switcher listed every clinic on the platform) |
| 10 | GET `/api/clinics` | session, operator sees all | n/a (tenant list) | none | "the clinic list shows only the caller's own clinic"; "the operator credential still lists every clinic" | **fixed** (returned every tenant to any signed-in user) |
| 11 | GET `/api/channels/status` | session | n/a (one gateway) | none | limitation 1 | ok |
| 12 | GET `/api/portal/patients/:phone` | session | yes (customer, conversation state and appointments all by `clinic_id`) | path `phone` | "patient record shows their bookings, and only their clinic's" | ok |
| 13 | GET `/api/portal/appointments/:id/slots` | session | yes (`WHERE id = ? AND clinic_id = ?`) | path `id`, query `date` (validated, only narrows the day) | "reschedule: another clinic's appointment id is not found" | ok |
| 14 | GET `/api/portal/search` | session | yes (`clinic_id = ?` on both queries) | query `q` (free text, matched inside the clinic only) | "search finds a patient by name and by phone, within the clinic"; "search ignores a one-letter query" | ok |
| 15 | GET `/api/portal/notifications` | session | yes | none | "tenant rotation: ... records" | ok |
| 16 | GET `/api/portal/handover` | session | yes | none | "the handover queue shows only this clinic's waiting chats" | ok |
| 17 | GET `/api/portal/overview` | session | yes | none | "tenant rotation: ... records"; dashboard switcher test (covers `/portal/overview`) | ok |
| 18 | GET `/api/portal/appointments` (filtered query) | session | yes | query `date`, `doctor`, `status` (each only narrows inside the clinic) | "tenant rotation: ... records" | ok |
| 19 | GET `/api/portal/reminders` | session | yes (`appointment_id = ? AND clinic_id = ?`) | query `appointment_id` | "reminders for another clinic's appointment are not returned" | **fixed 16:12** (was appointment id alone) |
| 20 | GET `/api/portal/appointments` (page alias, registered later) | session | yes | none | same as #18 | ok (the first registration of the path answers; this alias is unreachable) |
| 21 | GET `/api/portal/doctors-services` | session | yes | query `email`/`lang` ignored for data | "knowledge base and doctor management stay inside the clinic" | ok |
| 22 | GET `/login` | none (public) | n/a | none | `portalAuth.test.ts` | ok |
| 23 | GET `/select-clinic` | session, email must match the session | yes | query `email` (403/redirect on mismatch) | "the clinic picker page needs the session that owns the email" | **fixed 16:12** |
| 24 | GET `/api/portal/user/clinics` | session | yes | query `email` (403 on mismatch) | "the clinic list belongs to the caller, not to the email in the query" | **fixed 16:12** |
| 25 | GET `/api/portal/users` | session + owner | yes (`listUsersByClinic`) | none | `staff-accounts.test.ts` | ok |
| 26 | GET `/api/portal/knowledge-base` | session | yes (`listKnowledgeBase(clinicId)`) | none | "tenant rotation: ... records" | ok |
| 27 | GET `/api/portal/inbox` | session | yes | none | "tenant rotation: ... records" | ok |
| 28 | GET `/api/portal/channels/status` | session | n/a (one gateway) | none | limitation 1 | ok |
| 29 | GET `/qr` | session (since today) | n/a | none | `internal-auth-qr.test.ts` "the pairing QR needs a session" | **fixed** (was open) |
| 30 | GET `/qr.json` | session | n/a | none | same as #29 | **fixed** (was open) |
| 31 | GET `/qrcode.min.js` | none | n/a (static library, no tenant data) | none | n/a | ok |
| 32 | GET `/api/portal/auth/me` | session (verified token) | yes (payload clinic) | none | `portalAuth.test.ts` | ok |
| 33 | GET `/portal`, `/portal/overview`, `/portal/appointments`, `/portal/inbox`, `/portal/doctors-services`, `/portal/knowledge-base`, `/portal/channels`, `/portal/analytics` | session | yes for page data; **the switcher was every tenant** | none | "the dashboard switcher lists only the caller's own clinics" | **fixed** (same switcher as #9) |
| 34 | GET `/internal/clinic/:phoneNumberId` | operator (internal token) | n/a (resolver) | path `phone_number_id` | `internal-auth-qr.test.ts` "the internal clinic resolver refuses a caller without the shared secret" | ok (guarded; the gateway now sends the secret, see below) |
| 35 | GET `/api/portal/appointments/export.csv` (second registration) | session | yes | none | same as #5 | ok |

## What changed in this pass

1. **`GET /api/clinics` returned every tenant to any signed-in clinic user** — names, phone numbers,
   addresses, working hours and price lists for the whole platform. Now: a clinic user gets their
   own clinics, a platform admin or the operator credential gets all of them.
2. **The dashboard clinic switcher listed every clinic on the platform** (`/dashboard` and the eight
   `/portal/*` pages). Selecting another clinic was already refused by the auth middleware, so the
   leak was the tenant list itself — still a leak a buyer would call a bug. Now the switcher offers
   only the caller's clinics.
3. **`/qr` and `/qr.json` were open.** The gateway's pairing QR is what links a device to the clinic's
   WhatsApp number: whoever scans it receives that clinic's patient messages and can answer as the
   clinic. Both now need a signed-in session; the portal channels page still shows the QR to staff.
   `/qrcode.min.js` stays public (a static library, no tenant data).

## Found while sweeping (not a read route)

The sweep turned up a deployment-breaking bug in how the services authenticate to each other. The
engine guards `/internal/*` with `INTERNAL_API_TOKEN`, and `DEPLOYMENT.md` tells the operator to set
that token before `docker compose up`. Three call sites never sent it:

- gateway → engine `GET /internal/clinic/:phoneNumberId` (`resolveClinic.ts`) — every inbound message
  resolved to "clinic not found", so the webhook answered 404 and the patient got nothing;
- gateway → engine `POST /internal/event` (`toEngine.ts`) — the reply path would 401 as well;
- scheduler → gateway `POST /internal/send` (`reminders.ts`) — the 401 reads as a permanent 4xx
  rejection, so reminder rows were marked rejected and never retried.

The engine → gateway direction already sent the header (`gwFetch`), which is why the portal could
still show channel status while no message could arrive. All three now send it, proven by
`gateway/test/internal-token.test.ts` and a new scheduler case, and by the engine-side guard test.

## Limitations (recorded, not fixed)

1. **The engine↔gateway link is not clinic-aware** (same as `TENANT-SWEEP.md` limitation 1). The
   engine holds one gateway connection, so channel status and the QR it shows belong to whatever
   number that gateway serves. In the supported shape (one gateway per clinic number) that is the
   same clinic; on an engine serving several clinics, any signed-in clinic user sees that gateway's
   QR. Closing it needs the gateway to report which clinic its session belongs to.
2. **A portal token is accepted in the query string** (`?token=`) as well as the header and cookie
   (`extractToken`). Tokens in URLs end up in browser history and reverse-proxy logs. Nothing in the
   product needs it; it is kept because the smoke scripts use it. Worth removing before a sale.
3. **`/api/channels/status` and `/api/portal/channels/status` are duplicates** with the same body.
   Not a leak, just two names for one thing.
