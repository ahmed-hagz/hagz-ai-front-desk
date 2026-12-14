# Tenant sweep — every mutating portal route

Class 6 (tenant isolation) was producing one finding per rotation, so this is the finite version:
every route that can change data, with where its clinic comes from, whether the row lookup and the
write both carry that clinic, and the test that proves it.

Legend for "clinic": **session** = taken from the signed-in portal user (`clinicScope(req)`),
**body** = taken from the request body (a finding unless a guard refuses a mismatch), **none** =
the route has no clinic to resolve (public auth, internal token, or platform-level creation).

| # | Route | Clinic | Row lookup scoped | Write scoped | Proof | Verdict |
|---|-------|--------|-------------------|--------------|-------|---------|
| 1 | POST `/api/portal/appointments/:id/reschedule` | session | yes | yes | `portal-records.test.ts` "another clinic's appointment id is not found" | ok |
| 2 | PATCH `/api/portal/appointments/:id/status` | session | yes | yes | "clinic B cannot cancel or check in clinic A's appointment" | fixed 10:12 (was id-only) |
| 3 | PATCH `/api/portal/appointments/:id/attendance` | session | yes | yes | same test as #2 | fixed 10:12 (was id-only) |
| 4 | POST `/api/portal/appointments/manual` | session (was body) | yes | yes | "a body-supplied clinic_id cannot book into another clinic" (403, nothing created) | fixed 12:11 (defence in depth; the auth middleware already refused it) |
| 5 | POST `/api/portal/appointments/call-next` | session | yes | yes | "call-next only moves the caller's own queue" | ok |
| 6 | POST `/api/portal/notifications/seen` | session | yes | yes | "clinic B's owner cannot reach any of clinic A's records" (read sweep) | ok |
| 7 | POST `/api/portal/users` | session + owner | yes | yes | `staff-accounts.test.ts` "owner B cannot create an account into clinic A through a spoofed body" | ok |
| 8 | PATCH `/api/portal/users/:id` | session + owner | yes | yes | "owner B cannot disable clinic A's reception account" | ok |
| 9 | POST `/api/portal/knowledge-base` | session | yes (id ownership checked) | yes | "another clinic's knowledge-base id cannot be overwritten" | fixed 12:11 (upsert had no owner check) |
| 10 | DELETE `/api/portal/knowledge-base/:id` | session | yes | yes | "knowledge base and doctor management stay inside the clinic" | ok |
| 11 | POST `/api/portal/clinic/settings` | session | yes | yes | same test (doctors list not overwritten) | ok |
| 12 | POST `/api/portal/channels/disconnect` | session + owner | n/a | n/a | `staff-accounts.test.ts` "a receptionist cannot disconnect the clinic's WhatsApp session" | role fixed 10:13; see limitation 1 |
| 13 | POST `/api/portal/inbox/:phone/send` | session | yes (conversation state) | yes (state), see limitation 1 | not unit-tested (needs a gateway stub) | ok for data; see limitation 1 |
| 14 | POST `/api/conversations/:phone/takeover` | session | yes | yes | `cross-tenant/human-takeover.test.ts` | ok |
| 15 | POST `/api/conversations/:phone/send` | session | yes (state) | yes (state), see limitation 1 | not unit-tested (needs a gateway stub) | ok for data; see limitation 1 |
| 16 | POST `/api/clinic/settings` (non-portal alias) | session | yes | yes | same handler as #11 | ok |
| 17 | POST `/api/clinics` | operator credential | n/a | n/a | `clinic-creation.test.ts` | operator-only since 12:22; `ALLOW_SELF_SERVE_SIGNUP` (default **false**) opens it |
| 18 | POST `/api/portal/clinic/onboard` | session, refused unless the flag is on | n/a | n/a | `clinic-creation.test.ts` (owner and receptionist both 403, no row written) | refused by default since 12:22 |
| 19 | POST `/api/portal/auth/login` | none | n/a | n/a | `portalAuth` tests | ok |
| 20 | POST `/api/portal/auth/register` | none | n/a | n/a | redirects to signup | ok |
| 21 | POST `/api/portal/auth/signup` | none (creates a clinic + owner) | n/a | n/a | `clinic-creation.test.ts`, `first-run-signup.test.ts` | refused by default since 12:23; allowed once on a fresh install with no account |
| 22 | POST `/internal/event` | internal token | n/a | n/a | `internal` token tests | ok |

## Limitations (recorded, not fixed)

1. **The engine↔gateway link is not clinic-aware.** The engine holds one gateway connection
   (`GATEWAY_URL`), so actions that go out over WhatsApp — `inbox/:phone/send`,
   `conversations/:phone/send`, `channels/disconnect` — are scoped to the caller's clinic for
   everything the engine stores, but the WhatsApp number itself is whatever the gateway serves.
   In the documented shape (one gateway per clinic number) that is the same clinic. On an engine
   serving several clinics, any clinic's owner can disconnect it and any clinic's staff can send
   from it. Closing it needs the gateway to report which clinic its session belongs to.

## Resolved questions

1. **Who may create a clinic.** Operator only. `POST /api/clinics` requires the shared internal
   token; `POST /api/portal/clinic/onboard` refuses every signed-in clinic user, owner included,
   with a 403 that says why. Both sit behind `ALLOW_SELF_SERVE_SIGNUP`, **default false**, which
   opens them for a deployment that later adds billing and verification. Tests: with the flag off
   a receptionist and an owner are both refused on both routes and no clinic row is written, and
   the operator credential still works; with the flag on both routes behave as signup.
2. ~~The signup page still renders the form.~~ Fixed 12:25: the page reads the flag and, when
   signup is off, shows a single "Sign In" tab and a bilingual notice ("التسجيل مفتوح للمشغّل
   فقط") instead of the form. Verified by screenshot at 1280x900 and 390x844 and pinned by a test.
