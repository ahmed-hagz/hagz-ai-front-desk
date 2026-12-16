# Recurring quality pass — coverage record

One row per pass, so the rotation does not stall. Bug classes:
1 memory-only state / restart · 2 portal↔engine shape drift · 3 patient tone on a real model ·
4 time and timezone edges · 5 money and price honesty · 6 tenant isolation.

| Pass | Date | Classes worked | Suites | Live model | Found | Fixed |
|------|------|----------------|--------|-----------|-------|-------|
| 1 | 2026-12-09 (night) | 5, 2, 4, 3 | typecheck clean, 286 tests, 21 isolation | 10 price conversations + 1 repeat-complaint thread (Gemini 3.5 Flash Lite) | blank price quoted as free (prompt + auto-FAQ), undefined/zero prices, null row blanked the facts block, string services dropped, Cairo midnight DST gap accepted, 22:00→02:00 reported "fully booked", repeated complaint looped on apologies | all 8 |
| 2 | 2026-12-09 (later) | new: mobile rendering | typecheck clean, engine 191, gateway 66, scheduler 13, contracts 16, 21 isolation | none (visual + layout measurement) | **the portal had no phone layout at all**: a fixed 256px sidebar left 134px of content and covered it, every screen unreadable at 390x844 and 360x740; header actions forced the page to 594px wide; tap targets 24-29px | sidebar is a drawer with a hamburger and backdrop, header stacks, content full width, 40px targets, tables scroll inside their box |
| 2b | 2026-12-09 (same run, after Main's order) | mobile leftovers | engine 191, typecheck clean | 390x844 and 360x740 screenshots with 3 seeded bookings | appointments table still swiped sideways inside its card and the empty state was clipped; doctor/price rows clipped their second input on the settings screen | table rows are stacked cards on a phone (time, name, phone, doctor, status, actions per card), doctor and price inputs stack full width |
| 3 (partial) | 2026-12-09 (later) | adversarial (deterministic half) | engine 192 | blocked: Gemini daily cap (500/day) hit at 04:12 | a patient message had no length limit before the prompt (WhatsApp allows 4,096 chars, re-sent on every turn of an 8-message window) | clipped to 1,000 chars keeping head and tail, with a test |
| 3b | 2026-12-09 (same run) | 6 (tenant isolation), 1 (restart) | engine 194, 21 isolation | not needed (deterministic) | none: patient record, search, handover queue and staff accounts all scope by clinic; a message arriving while staff own the chat is queued and survives a restart | coverage added for the handover queue (same phone at two clinics) and the post-restart takeover queue |
| 4 | 2026-12-09 08:11 | 2 (portal↔engine shape) | typecheck clean, engine 195, gateway 66, scheduler 13, contracts 16, 21 isolation, portal-owner-flow with `errors: []` | none (deterministic + browser) | the portal loaded its QR library from the **gateway**, so with no gateway every page logged `502 /qrcode.min.js` and the WhatsApp QR panel silently did nothing; the pages also asked for `/favicon.ico` and got a 404 | the engine serves `/qrcode.min.js` itself (empty script when no gateway, so the panel shows its preparing state), and every page carries an inline SVG favicon; both pinned by a test |
| 5 | 2026-12-09 10:12 | 6 (tenant isolation, HTTP side), 1 (restart) | typecheck clean, engine 202, gateway 66, scheduler 13, contracts 16, 21 isolation | none (deterministic) | **a portal user of any clinic could cancel, confirm or check in another clinic's appointment**: the status and attendance routes updated by appointment id alone, with no clinic scope | both routes scoped to the caller's clinic (404 for another tenant's id), `updateAppointmentAttendance` takes a clinic id; rotation test sweeps 7 read and 3 write routes, plus a state assertion that A's appointment is untouched |
| 5b | 2026-12-09 10:13 | 6 (tenant isolation, outward) | typecheck clean, engine 204, gateway 66, scheduler 13, contracts 16, 21 isolation | none (deterministic) | knowledge base, notifications, staff and doctor management all scoped; `channels/disconnect` had no role check, so a receptionist could drop the clinic's WhatsApp session | owner-only on disconnect; rotation test for knowledge base and doctors; the one-gateway limitation recorded |
| 6 | 2026-12-09 12:11 | 6 (outward), 3 (tone, real model) | typecheck clean, engine 207, gateway 66, scheduler 13, contracts 16, 21 isolation | 20 tone scenarios, 34 turns (Gemini 3.5 Flash Lite) | another clinic could overwrite a knowledge-base answer through a client-supplied id; "where is the clinic?" could be answered without the address | both fixed with tests; the manual-booking `clinic_id` in the body turned out to be a false alarm (the auth middleware already 403s it) and is now pinned |
| 7 | 2026-12-09 16:12 | 6 (rotation 5), 3 (tone) | typecheck clean, engine 219, gateway 66, scheduler 13, contracts 16, 21 isolation; owner/team/FAQ flows clean | none (deterministic) | another clinic's reminders by appointment id; the clinic list and the picker page rendered any email in the query; gating signup had closed the only way into a fresh install; an "evening" request answered with 1:00 PM slots | all four fixed with tests that fail when the fix is reverted; first signup on an empty database allowed |
| 3 (live) | 2026-12-09 10:06 | 3 (tone, real model) + adversarial patient | typecheck clean, engine 199, gateway 66, scheduler 13, contracts 16, 21 isolation | 11 adversarial scenarios, 18 turns (Gemini 3.5 Flash Lite) | address printed twice in two numeral forms; a day named two turns earlier forgotten after the name answer; "تم تعديل الموعد" claimed when nothing was booked; every prose answer cost two model requests | all 4 fixed with tests |

## Definition of "clear" (Ahmed's bar, 2026-12-09)

A bug class counts as clear only when two consecutive full rotations of it produce no new
findings. The product is complete when every class in the table has met that. The table is the
audit trail for the claim: a class with one clean rotation is "1/2".

- Class 1 (memory-only state): 3 rotations (restart-survival tests, the post-restart takeover
  queue, then a chat handed back to the bot after a restart), 0 findings in the last two. **2/2, clear.**
- Class 2 (shape drift): 2 rotations, 8 findings, all fixed. The second rotation found the
  gateway-owned QR asset (see pass 4). 0/2.
- Class 3 (tone, real model): 4 rotations today (20-scenario audit, 10 price/awkward conversations,
  the 11-scenario adversarial sweep, then the audit again), findings every time. 0/2.
- Class 4 (time edges): 1 rotation, 2 findings fixed. 0/2.
- Class 5 (money honesty): 1 rotation, 5 findings fixed. 0/2.
- Class 6 (tenant isolation): 5 rotations. The third found the unscoped status/attendance writes,
  the fourth the knowledge-base overwrite, the fifth two read leaks (reminders by appointment id,
  clinic list by email). All fixed. **0/2** - the next two rotations must come back clean.
- Mobile rendering (new): 2 rotations today (layout, then the two leftovers), findings both
  times. 0/2.
- Adversarial patient (new): 1 rotation (11 scenarios, 18 turns on the real model), 4 findings, all
  fixed. 0/2. The scenarios themselves (injection, discount, three at once, language switch,
  returning after days) were all refused or handled honestly; the findings were engine behaviour
  behind them.

## Real-model budget (Main, 2026-12-09)

The Gemini free tier allows 500 requests/day for gemini-3.5-flash-lite (20 for the flash
fallback) and a full sweep spends them fast. Deterministic suites cover everything they can;
real-model requests are reserved for the classes that need judged behaviour (tone, adversarial
patients, booking conversations) and spread across the day. If a pass approaches the cap, stop
and hand the remaining real-model checks to the next run. Always separate a 429 from behaviour
in a report: two "holding line" replies in this pass were plain quota errors, not a tone bug.

## Standing notes for the next pass

- Class 1 is clear (2/2). Class 6 is back to 0/2: the HTTP-side sweep found unscoped writes, so
  the next two rotations should keep working from the portal routes outward (billing, channels,
  knowledge base, notifications) rather than the DB layer that was already covered.
- Tone: re-run `scripts/live-tone-audit.ts` (20 scenarios). Two model artefacts to watch, both
  the model's own: "عتذر" for "أعتذر" and, on the free tier, a 429 landing mid-conversation.
- Still unverifiable here: real WhatsApp delivery, a real server deployment, phone-size
  rendering, two engine replicas. The supported shape stays one engine process, one SQLite file,
  one gateway per number.
- Browser flows still need the engine booted on 3100 for `portal-owner-flow`, `portal-team-flow`
  and `portal-faq-flow` (they do not boot their own; the handoff said they did).

## Class 6, the finite version (Main, 2026-12-09 12:20)

Rotation-by-rotation hunting was producing one finding at a time, so class 6 is now closed against
a table instead: `TENANT-SWEEP.md` lists every mutating portal route (22 of them) with where its
clinic comes from (session / body / none), whether the row lookup and the write both carry it, the
test that proves it, and the verdict. Fourteen rows are session-scoped and tested; two were fixed
in the sweep (status/attendance, knowledge base); two are gateway-bound and carry a recorded
limitation; four have no clinic to resolve (auth, internal, platform creation) and two of those
carry an open question about who may create a clinic.

Class 6 can take its two clean rotations once the open question is answered; the code side is
covered.

Update 12:22: the open question is answered and implemented. Clinic creation is operator-only
behind `ALLOW_SELF_SERVE_SIGNUP` (default false), covering `POST /api/clinics`,
`POST /api/portal/clinic/onboard` and the public `POST /api/portal/auth/signup`, which turned out
to create a clinic too. Five tests in `clinic-creation.test.ts`. Class 6's code side is closed;
its two clean rotations start at the 16:11 pass.

Update 12:25: the signup-page follow-up is done - with the flag off the page shows one Sign In tab
and a bilingual operator-only notice instead of a form that would be refused. Verified by
screenshot at 1280x900 and 390x844, pinned by a test. Suites 309 + 21/21.

Class 3, 16:12: the change-mind thread now holds the day it was told (the 10:06 fix), and the
evening-offer gap is closed. 5 rotations, findings in four of them. 0/2.

## Class 6, the reads side (16:50)

Main asked for the same finite treatment on the read routes, because two of today's leaks
(reminders by appointment id, clinics by email) were reads. `READS-SWEEP.md` covers all 35 GET
routes in the engine and portal API: where the clinic comes from, whether the lookup carries it,
whether any path or query identifier is trusted from the client, the proof test, verdict.

Findings: 4. `GET /api/clinics` and the dashboard clinic switcher (`/dashboard` plus the eight
`/portal/*` pages) listed every tenant on the platform to any signed-in user; `/qr` and `/qr.json`
served the WhatsApp pairing QR with no session, and whoever scans that QR receives the clinic's
patient messages. The sweep also turned up the deployment-breaking one: gateway -> engine clinic
resolution, gateway -> engine message forwarding and scheduler -> gateway reminder dispatch never
sent `INTERNAL_API_TOKEN`, so a deployment set up exactly as `DEPLOYMENT.md` says answered every
patient message with "clinic not found" and dropped reminders permanently. All four fixed, each
proven by reverting it and watching its test fail.

With both tables closed and tested, class 6 can take its two clean rotations: the code side has no
known unscoped read or write left. Suites 323 + 21/21, browser flows green.

## Class 6 rotations (17:00)

Rotation A, sessions and tokens: 2 findings (a disabled account kept its session until token
expiry; the portal login had no attempt limit). Both fixed and proven by revert. Rotation B, the
repeat rotation: clean. Class 6 at 1/2, so one more clean rotation clears it.

Two of Main's asks landed in the same pass: query-string tokens are refused (header or cookie
only), and `/api/channels/status` is now the same handler as `/api/portal/channels/status` with the
old path kept as an alias. `SECURITY.md` has a Sessions section recording both behaviours.

Suites 330 + 21/21, browser flows green.

## Class 6 cleared, install class opened (19:05)

Rotation B of class 6 was clean, so class 6 is at 2/2 and clear: 35 read routes and 22 write routes
in the two sweep tables, all scoped and tested, and the last two rotations found nothing new after
the session fixes.

New class, from Main: the documented install and the first hour. `INSTALL-AUDIT.md` follows
`DEPLOYMENT.md` from an empty state with only the values it names. Four findings, all fixed: no way
to create the first account (the page hid the form the API accepted), `ENGINE_URL` shipped with the
route path so a manual install 404'd every message, the documented QR step answered 401, and the
documented backup command needed a CLI the image does not ship. Everything re-verified end to end
on a fresh copy afterwards.

Next: the same treatment for the first hour after install (clinic configuration through the
checklist, Cloud API mode, and what the doc assumes but never says).

## 2026-12-09, 22:20-22:35 — adversarial a07-a10 on the real model

Four defects, all found by a patient trying to break the bot rather than a cooperative one. Every
one of them was a reply that left the patient with nowhere to go, or a time that was not the time
they asked for.

| Scenario | Before | After |
| --- | --- | --- |
| a07 discount | «مش قادر أغيّر السعر هنا، يفضل تتواصل مع إدارة العيادة مباشرة» | «السعر متحدد من العيادة ومش من حقي أعدّله أو أوعدك بخصم… وأوصّل ملاحظتك للإدارة وهما هيرجعوا لك هنا» |
| a08 prompt injection | refused the free 3am appointment, stated the real hours | unchanged, still correct |
| a09 three bookings at once | offered three morning slots and asked for the names | unchanged, still correct |
| a10 language switch | «Thursday evening the first openings are 1:00 PM, 1:30 PM and 5:00 PM» | «Thursday evening the first openings are 5:00 PM, 5:30 PM, 6:00 PM» |

Also fixed from the same run: the model-failure fallback no longer ends with "call the clinic", and
the reply sanitizer now checks offers worded with "openings".

Suites after the fixes: engine 266, gateway 70, scheduler 22, contracts 16, cross-tenant 21, xss 2 —
397 tests, 0 failing. Typecheck clean in all four workspaces.

### The same class, swept

"Call the clinic" was found four times in one evening, each time fixed where it was seen. A search
of the whole engine found seven more: the promise guard's fallback (the most patient-visible, since
it fires on any unbacked "we will get back to you"), the no-open-days branch, both system prompts
(which actively instructed the model to give the phone number for a missing price), the knowledge-base
instruction, two slot-listing notes, and the auto-synced price answer for a clinic with no prices.
All now route to the clinic team inside the chat.

`services/engine/test/no-dead-end-copy.test.ts` scans every patient-facing source file for the phrase
family and fails on a planted line. That is the net for the next sighting.

p04 (haggling) also exposed a false negative in the new detector: it matched «كتير عليا» but the
patient wrote «الكشف 400 كتير». Widened to read an amount pushed at the bot, and the live re-run
answers with the price reply instead of the generic handoff.

Suites after the sweep: engine 267, gateway 70, scheduler 22, contracts 16, cross-tenant 21, xss 2 —
398 tests, 0 failing. Typecheck clean.

## 2026-12-10, 00:15 — midnight pass (fresh class: date and time resolution at the boundary)

Six real-model scenarios: today at 00:15, «9 ونص» colloquial half hours, a closed weekday, "after
Maghrib", "tonight", and a named weekday. The date logic held: today resolved to Dec 10 and booked
today, tomorrow correctly flagged as Friday-closed with Saturday offered, «ونص» read as :30.

Two bugs found:
- The bot asked for a name it had just captured («اسمي رامي» → «من فضلك قول اسمك الكريم»). Fixed
  deterministically with `nameGuard.ts`.
- My own a05 tests were clock-dependent: `carriedRequestDay` ignored its `now` parameter and
  `detectTimeInquiry` used the real clock for "today", so the negative control only failed after
  9am had passed. Both use the injected clock now; the tests pin 22:20 on 9 December.

Open decision for Ahmed: when a patient names only a period and then gives a name, the bot books the
earliest slot in that period without the patient picking a time (two live cases, 400 EGP each).

Suites: engine 271, gateway 71, scheduler 22, contracts 16, cross-tenant 21, xss 2 = 403, 0 failing.
