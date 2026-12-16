### 2026-12-13 — the front desk answers like a person, and stops inventing

Written for a clinic owner as much as for whoever reads the code next: what changed, and why it mattered.

**Booking a patient, in English as well as Arabic.** An English-speaking patient could pick a time and give their name and still end the day with no appointment: the assistant asked for the name in its own words, nothing was held, and the booking was never written. The engine asks for the name itself, holds the slot, writes the appointment and then writes the confirmation from the row it just created. A name that arrives while a time is on the table books even when the assistant's own wording never asked for the name, and a booking the assistant claims for a free slot is written rather than contradicted. The day comes from what the patient or the assistant actually said — «بكرة», "tomorrow", a weekday, a time inside a range the assistant quoted — and a time the assistant had already confirmed is never quietly moved onto the day of an older offer. While the model is unreachable, a patient who asks to book and names a time still gets the slot held and is asked for their name by the engine, instead of being handed to the clinic without an appointment. A patient who changes the time while giving their name books the time they just said — the correction always wins — and a filler word like "actually" or «خليها» is never written on the appointment as their name. This still depends on the model's wording in some runs: of six live runs tonight, four booked at the name turn and two ended with the patient asked to confirm a time they had already chosen. Arabic had been fine; both languages now behave the same.

**A patient stuck at the name step is handed to the clinic, not looped.** Someone who kept answering "yes" was asked for their name six times and nothing was written. After three asks the clinic is told, with one row for the episode, and the held time is released with the handoff: a conversation that has just promised a person must not also complete a booking behind it (2026-12-13, found by the independent check).

**The time a patient names is the time that is kept.** «بكرة الساعة ٦ المغرب» and "tomorrow at 10.30" were sometimes answered with today's slots, because the day was lost when a refusal re-offered times. It is now read from the patient's own message whatever the reason for the refusal. A day the assistant cannot resolve at all — «الأسبوع الجاي», "next week", "this weekend", «آخر الشهر» — is asked about rather than answered with today.

**Cancelling and not turning up.** «مش هقدر أجي» before the appointment now cancels it, frees the slot, and tells the clinic; a patient who reports a missed appointment is recorded as a no-show. An appointment that ends with nobody attending is marked no-show by the engine itself, so the clinic's day list stops showing a patient who never came. On the turn that records a no-show the engine writes the reply itself — it thanks the patient, says the appointment is recorded as not attended, and offers a new one — so the answer cannot contradict the record or leave the patient with nothing to do next. The grace window is the appointment's own length with a 30-minute floor, and a patient the clinic has already seen is never overwritten.

**The assistant no longer invents facts about the clinic.** Asked «فيه باركنج؟», it used to say "yes" with nothing behind it. Now, when a patient asks about parking, wifi, access, walk-ins, cards, the pharmacy, the waiting room, the lift, the toilet, receipts or opening hours, the clinic's own recorded answer is what the patient gets, word for word; if the clinic has not recorded one, the question goes to the staff and the patient is told so. A booking made in the same message still happens. If the clinic has no record of something, the patient hears that the clinic will come back to them — never a guess.

**A patient in pain reaches the clinic.** «ضرسي بيوجعني» was answered with a list of services and no one at the clinic was told. Now, when the assistant's own answer is about an emergency, a hospital or pain, or when the patient's message describes pain, bleeding, swelling, fever or an injury, the clinic is told with a notification and the patient is offered the nearest appointment. If the assistant told the patient to go to the nearest emergency room, that advice is kept and the appointment offer comes after it: for a dental emergency, an emergency department is the right place, and the clinic still needs to know. A message about somebody else does not raise an urgent alert on its own, but one that describes something needing emergency care does — a child bleeding now reaches the clinic, a friend's toothache does not. The assistant's own reply counts only when it points at an emergency service or says the doctor will answer at the visit; a reply that merely contains the word pain no longer counts, which is how a question about sensitive teeth turned into an urgent row. Checked live on the real model: 13 urgent phrasings in both languages reached the clinic with a booking offer and 4 ordinary messages wrote nothing; the widened pain words and the narrowed reply rule are covered by tests and are due the same live re-run.

**Smaller things, all of them visible to a patient.** The English cancellation line reads properly ("for tomorrow at 4:00 PM"). The confirmation never runs into the clinic's recorded answer in one sentence. The same question from the same patient within ten minutes is one row for the clinic, not three.

**How each of these was checked, so you can weigh it.**
- Live, on the real model, repeatedly: booking in English (name first, a "yes" first, and a name given after the assistant had handed the conversation to the clinic), booking in Arabic, a parking question asked in the same message as a booking, the assistant no longer inventing clinic facts, the stuck-patient handoff, and the pain message in both languages.
- By automated tests only: the day the patient names, the no-show sweep, the row de-duplication, the English cancellation wording.
- Live on the real model: the no-show reply (six phrasings, both languages, each one recorded the no-show and offered a new appointment), and a name given after a time is on the table in both languages, including a bare name with no «اسمي» in front of it (six runs each, every one booked).
- A clinic filing an answer under the wrong heading is still sent as written: the assistant cannot tell that the heading is wrong.
- The list of subjects it can answer from the clinic's records is closed: parking, wifi, access, walk-ins, cards, pharmacy, waiting room, lift, toilet, receipts, opening hours.

**One conversation is served one turn at a time, and one clinic cannot starve the others.** Two messages from the same patient arriving together used to run at the same time: both read the same state, the replies could land in the wrong order, and the second could overwrite the first patient's booking. The queue now serialises a conversation while leaving the clinic's other slot free for other patients, and the rest of it is unchanged: turns run round-robin across clinics, a clinic is refused past twenty pending (those patients get the apology line and the clinic gets a row, never a silent drop), and a hung model call holds its slot only until the engine's own turn budget ends it. Measured with a stub model at 80 ms: fifty clinics, three patients each, p50 wait 1.4 s, p95 2.8 s, worst clinic 3.0 s, every turn served, queue drained to zero; one clinic flooding forty turns left ten quiet clinics waiting at most 0.9 s. Capacity is slots times model speed: at four slots and a real model at about 2.5 s a call that is roughly 1.6 turns a second, so a burst of 150 turns across fifty clinics makes the last clinic wait about ninety seconds even though nobody starves. For fifty clinics comfortable from day one, set `TURN_QUEUE_TOTAL` to 8-16 and use a key with enough requests per minute; the default stays at 4 so that no clinic's latency changes without a decision.

**A second provider can answer the same turn.** The engine can now be pointed at a chain of OpenAI-compatible providers by configuration alone (`LLM_PROVIDERS`, with `LLM_<NAME>_API_KEY`, `LLM_<NAME>_MODEL`, `LLM_<NAME>_BASE_URL`). A provider that says its quota is gone or its key is refused is marked spent for the day and skipped, the next provider answers the same turn, and the provider that answered is logged so a test result says what produced it. Rate limits are not spend: those still wait and retry. Nothing rotates accounts or projects to get fresh quota. The fallback happens inside a single model call, so a turn that already wrote an appointment is never re-run, and when the whole chain is spent the turn ends exactly like the model-down path — the patient's stated time is held, the engine asks for the name in its own words, and the name writes the appointment.

**A patient who comes back is not a new patient.** A booking conversation interrupted by a dropped connection resumes: a held time survives an hour of silence in both languages, and the name that arrives books the time the patient stated. A hold that has gone stale while another patient took that time writes nothing and moves nothing, and a patient who already has an appointment never gets a second one from a resumed conversation. Pinned by tests; the behaviour was already right, so nothing in the write path changed for it.

**One test was reading the wall clock.** The refusal test that asserts the first offer is today's cannot hold after today's last slot, so it passed all afternoon and failed at 23:00. The engine was right to offer tomorrow; the test now skips after 23:00 with the reason written in, and pinning it with a fixed clock is the better fix to come.

### 2026-12-10 (midday) — the engine may not mix two clocks

- `detectTimeInquiry` accepted a clock (`nowMs`) and used it for the day maths, but passed nothing to the availability lookup, so the slots were computed against the real clock while "tomorrow" came from the injected one. Two call sites now hand the caller's clock down (`listAvailableSlots(day, clinic, null, { now: new Date(nowMs) })`). Production behaviour is unchanged (`nowMs` defaults to `Date.now()`); what changes is that the function can no longer be half-frozen, and the carried-day test passes unmodified.
- Why it matters beyond the test: this is the third clock-plumbing defect in a day (carriedRequestDay ignoring its `now`, then this twice). The failure mode is always the same shape — a clock is accepted, then not passed down, and the answer silently comes from the real one.
- **A test whose fixture names a real calendar day goes red in the afternoon and green in the morning.** `test/time-carry.test.ts` uses NOW_MS 2026-12-09 22:20 Cairo and TOMORROW 2026-12-10, so its "tomorrow" is the real today. Leave the fixture alone: a red-at-noon run is a real signal that some path is reading the wall clock, not a flaky test to be loosened. Loosening it would have hidden the defect above.
- The name guard now fires whenever the name is already known (`capturedNameThisTurn || conversation.context.name`), not only when it was captured this turn, with the reason in a comment next to the condition. Proof: `test/name-ask-wiring.test.ts` fails on the old condition with the live three-times reply and passes on the new one.
- A refused slot can no longer end a turn silently: every slot check in `conversation.ts` goes through `acceptsSlot`, and a refusal is replaced by the engine's own re-offer from the recorded offer list (`slotRefusal` in `server.ts`), with the state left at `choosing_slot`.

- The invented-slot rule is ON. `judgeProposedSlot` now sits in `validateSlot`, and a refused proposal is replaced by the engine's own re-offer in the same turn. Two things had to be fixed before it could hold:
  - The engine only remembered the offers it had to correct, so a model that named real times itself left the rule blind (`flows.ts`). It now records every offer it makes.
  - The persisted conversation context is an allowlist (name, doctorName, history), so the recorded offer was lost on every restart and redeploy. `offeredSlots` is now persisted.
- The restart-survival fixture's stub proposed `2036-08-09T10:00:00` — a decade out, never shown to anyone — and the engine booked it, so that test was passing on this hole. The stub now proposes the slot the engine offered; the assertion is unchanged. The hole itself is pinned by `test/invented-slot.test.ts`: a real, bookable slot the engine never offered is refused, no appointment is written, the patient gets a re-offer from the recorded list, and the flow returns to picking a time.
- A refusal is not a lost race. The "the model claimed a booking it did not write" handler used to overwrite the engine's re-offer with "someone took that time just before we confirmed it" — nobody took it, the engine refused it. It now steps aside when the turn ended in a refusal, and the offer sanitiser no longer rewrites the engine's own re-offer.
- `test/clock-plumbing.test.ts`: a source scan that fails when a function accepting `now`/`nowMs` calls a time-sensitive helper without handing the clock over. It names the function and the call. Proven by putting the `detectTimeInquiry` defect back and watching it fail on that exact line.
- jsdom has no `scrollIntoView`; the dashboard test environment now shims it instead of the page carrying a guard for a method every real browser has.

- The rule is proven not to stand between a patient and a booking: `test/legit-booking-path.test.ts` walks offer -> patient names the offered time -> name -> confirm -> booked, and separately a time the patient states that was never offered -> booked. Two defects fell out of it:
  - `namesClockTime` only saw colon times, so «خليها 3 العصر» — how patients actually say a time — counted as no time at all, and the rule refused the patient's own booking. It now reads a bare hour with a part of the day (`test/names-clock-time.test.ts`).
  - `validateSlot` read the patient's text from the closure that built the Conversation, which is the first turn's message. On later turns it judged the wrong sentence. It now reads the latest user message from the conversation.
- A refusal now says which kind it is: «الوقت ده مش من اللي عرضته عليك» when the model invented it, «الوقت ده مش متاح» when it was taken or off-grid. Before, both read as an invention.

### Security

- Deny-by-default portal middleware with an exact allowlist and normalized paths; `clinicScope` reads the session only (Critical, C1).
- Stored text is escaped everywhere it reaches HTML; chat list built with `textContent`; httpOnly session cookie; no localStorage token; CSP, X-Frame-Options, nosniff, Referrer-Policy (H1, M3).
- `/qr` and `/qr.json` are owner-only and rate-limited; nginx example no longer proxies the gateway port (H2, M1).
- Retention purge now covers `message_log`, old notifications and free text in old audit rows; escalation no longer stores the patient's message (H3).
- Logs carry identifiers and lengths only: no patient number, reply text, knowledge-base answer, transcript or model output at info level (L2). Tailwind is vendored and served locally, so no third-party script runs on a session page (L8). The compose file no longer bind-mounts source over the image (L6), and the README describes what actually enforces tenant isolation (L3).
- `/api/health` now answers; it was allowlisted with no route and returned 404 on a clean install.
- The inbox table and every other data-driven control is built as DOM nodes with textContent and listeners attached in script; no patient or staff value reaches innerHTML or an inline handler (round 2, H1). Proof: scripts/xss-repro.ts.
- The retention purge compares phone identifiers in one form and never deletes a conversation still in the staff handover queue, and the audit scrub is recursive (round 2, H3). Proof: two new tests in services/scheduler/test/retention.test.ts.
- Logout revokes the session server-side, logout answers 200 with no session, and a dead cookie is cleared instead of answered with a 401 body. The gateway no longer logs request bodies or full chat ids. npm audit fix: critical advisories 2 to 0.
- Session tokens carry a random `jti`, so revocation is per session even for two logins in the same second; the retention purge keys the conversation delete on `(clinic_id, customer_id)`; the team list is built as DOM nodes (round 3 hardening).
- `npm run test:xss` (part of `npm test`) fails when a value is interpolated into an inline handler, and drives the served dashboard in jsdom with stored-XSS payloads.
- zod upgraded to 4.6.7 across all four services; remaining advisories are the WhatsApp Web transport chain and are documented as accepted risk in SECURITY.md.
- Debug routes removed from the gateway (M2). Role checks on settings, knowledge base and outbound sends (M4). Account-keyed login throttle, 10-character password floor, 100 KB body limit, logout route (M5, M7, L7). First-run signup claim is atomic (L5). Demo-admin fallback deleted (L4).

### Product

- A patient asking the price of a service the clinic never priced used to be sent back to the clinic's own number. The bot IS that number, so the answer was a dead end. The reply is now deterministic (not model-chosen, because it promises a callback): the price is not recorded, the question goes to the clinic team, they will get back to the patient, and the booking offer stays open in the same message. The handoff is real: a `price_question` notification that the portal's waiting queue includes, recorded without switching on human takeover, so the patient can still book on the next turn. Proof: `scripts/unpriced-handoff-check.ts` (ar + en + priced control + queue + no-takeover) and `services/engine/test/unpricedService.test.ts`.
- Turns are queued per clinic and served round-robin, so a burst at one clinic delays only that clinic's own patients: 4 turns running overall, 2 per clinic, 20 waiting per clinic, all three env-tunable (`TURN_QUEUE_TOTAL`, `TURN_QUEUE_PER_CLINIC`, `TURN_QUEUE_MAX_PER_CLINIC`). A clinic past its waiting cap gets the polite holding line and a `skipped` queue entry rather than a dropped message. Proof: `services/engine/test/turnQueue.test.ts` (5 tests) and `scripts/queue-fairness-check.ts`, where a six-turn burst at clinic A and one turn at clinic B put B second in completion order, not last.
- The real model kept answering missing prices with the clinic's own number on two shapes the first fix missed: a whole price-list question, and a service named in English against an Arabic price list. A reply-level guard now catches any price answer that mentions the clinic's own number or tells the patient to call the clinic, replaces it with the handoff, and records the queue entry. Found live on the real key, not by the stub.
- A booking that lost its slot mid-flow crashed the turn: `createAppointment` refused the write atomically, but the refusal threw out of the conversation, so the patient got nothing while the reply already said the appointment was booked. A lost race now answers «الوقت ده مبقاش متاح...»، writes nothing, reports `committedWrite` false and stays on choosing a slot. `commitBooking` also re-checks the slot against the clock and calendar before writing, which closes the day-rollover case. Proof: `services/engine/test/slot-race.test.ts`.
- `REMINDER-TEMPLATES.md`: what Meta allows in a utility reminder, the ready-to-submit Arabic template, and the finding that reminders currently go out as free-form text, so a reminder outside the 24-hour window is refused and marked failed with nothing shown in the portal.
- Booking confirmation (Ahmed's call, 2026-12-10): when the patient has named only a period («الصبح») and never a clock time, the engine no longer writes the appointment on the strength of the model's choice. It shows the exact slot it picked and asks for a yes, then books on that yes; a named time or an already-asked confirmation books straight away, with no second question. Live: «اسمي سامح» → «أحجزلك 9:00 صباحاً يوم 2026-12-10؟ رد بـ "أيوه" وأنا أثبّت الحجز.» Proof: two tests in `conversation.test.ts` (gated and ungated paths).
- Clock pass: two tests were only correct at certain hours. `flows.test.ts` read `today`/`tomorrow` from the real clock twice and could straddle midnight; `clinic-config.test.ts` computed "now + 120 minutes" from the real clock, so it failed whenever it ran between 22:00 and midnight. Both now pin the clock; the one assertion that genuinely needs the real clock (the current minute is never bookable) says so in a comment.
- Midnight pass (00:15): the bot asked for a name the patient had just given («اسمي رامي» → «من فضلك قول اسمك الكريم»). When a name is captured on the turn, any name request in the model's reply is now dropped and the real question survives (`services/engine/src/nameGuard.ts`, 4 tests).
- Midnight pass also exposed a defect in the a05 fix itself: `carriedRequestDay` accepted a clock and ignored it, and `detectTimeInquiry` read "today" from the real clock, so three time-carry tests passed at 22:20 and failed at 00:20. Both now use the injected clock and the tests pin it to the original moment, so the negative control proves the bug at any hour.
- Gateway: the Cloud API default Graph version was v21.0, which Meta retires on 21 January 2027 (their version table, read 2026-12-09). Default is now v26.0 (released 29 July 2026), still overridable with `META_GRAPH_VERSION`, with a test that fails if the default is a retired version. Proof: `services/gateway/test/cloud-template.test.ts`.
- Swept the whole engine for the "call the clinic" dead end rather than fixing it one sighting at a time. Seven survivors fixed: the promise guard's fallback (the one patients hit most, since it replaces any unbacked "we will get back to you"), the no-open-days branch in `flows.ts`, the Arabic and English system prompts that told the model to say "call the clinic on {phone}" for a missing price, the knowledge-base instruction in `rag.ts`, the two slot-listing notes that said "give the clinic number", and the auto-synced price answer used when a clinic has no prices at all. Each now routes to the clinic team in the chat. New guard `services/engine/test/no-dead-end-copy.test.ts` scans every patient-facing source file for the phrase family, so the next one is caught by search: proven by planting a dead-end line (fails) and removing it (passes).
- p04 haggling verdict, and the false negative it exposed: the first run answered with the generic handoff because the haggle detector only matched «كتير عليا» and the patient said «400 كتير». The detector now also reads an amount pushed at the bot (`\d+ كتير`, `اعمليها 250`), and a patient naming a time («خليها 9 الصبح») is still not haggling. Re-run gives the price answer: «السعر متحدد من العيادة ومش من حقي أعدّله أو أوعدك بخصم…».
- Adversarial pass a07-a10 (real model) found four defects and all four are fixed: (1) a discount request ended with «يفضل تتواصل مع إدارة العيادة مباشرة» — a dead end, since this chat is the clinic's line; the referral guard now catches «تواصل مع إدارة العيادة / الاستقبال / clinic management» as well as the phone number, and answers haggling honestly (price is the clinic's to set, no promise of a discount) with a booking offer and a note carried to the team, queued as `price_question`. (2) The prompt labelled every slot from 13:00 as "evening", so «Thursday evening» was answered with 1:00 PM and 1:30 PM; slots are now grouped morning / afternoon / evening on the same boundaries the reply sanitizer enforces (`slotPeriod`), and 17:00 onward is evening. (3) The sanitizer's offer gate only matched "available", so a reply worded "the first openings are…" skipped the slot check entirely; "openings", "slots" and "times" now trip it. (4) The model-failure fallback ended with «تقدر تكلم العيادة على طول» — the same circular route; it now asks the patient to resend and says the message goes to the clinic team here. Proof: `services/engine/test/slot-period.test.ts`, new cases in `unpricedService.test.ts` and `flows.test.ts`, and `A07-A10-adversarial-before.jsonl` / `A07-A10-adversarial-after.jsonl`.
- Reminders now respect Meta's 24-hour customer service window: inside it a reminder goes as free-form text, outside it as the approved utility template (`appointment_reminder`, four body parameters), and the mode is stored per reminder. The gateway's `/internal/send` accepts a `template` payload and posts `type: template` on the Cloud transport, falling back to text on the Web transport. A refused reminder is labelled `refused` and counted on the inbox line «التذكيرات: … بقالب معتمد · … رسالة عادية · … مستنية · … مرفوضة», in red when anything was refused. Proof: `services/scheduler/test/reminder-window.test.ts`, `services/gateway/test/cloud-template.test.ts`, and the inbox screenshot with seeded modes. The template itself is not submitted to Meta yet and nothing here has been sent to a real number.
- a05, the change-of-mind turn: «خليها 9 الصبح» after «عايز أحجز بكرة» was resolved against *today*, which had already passed, so the bot re-asked for a time it had just offered. The day the patient chose now travels with the conversation (`carriedRequestDay`), `detectTimeInquiry` takes it plus an injectable clock, and the time keyword gate accepts «الصبح» / «بعد الضهر» / «خليها». Proof: `services/engine/test/time-carry.test.ts`, including the negative control that reproduces the old miss, and `A05-adversarial-before.jsonl` / `A05-adversarial-after.jsonl`.
- A repeated complaint no longer sends the patient to the clinic's own number: it acknowledges the miss once, promises a callback in the chat, keeps the booking offer open, and records a `complaint` entry that the waiting queue orders ahead of everything else.
- Regression found while testing the above: the reply closure captured the message that created the conversation, so a follow-up turn could be answered from the previous turn's text. The unpriced check now reads the latest user message from the turn itself.

# CHANGELOG — quality run of 2026-12-09

Baseline: `hagz-final-build-2026-12-09-v2-1066243e.zip` (the 03:32 build Ahmed holds).
This file covers everything changed after it. Detail, with transcripts and reasoning, is in
`FIXES-2026-12-09.md`; the rotation record is in `QUALITY-PASSES.md`.

## Test status at this checkpoint

| Suite | Tests | Result |
|---|---|---|
| typecheck (`tsc --noEmit`, all services) | — | clean |
| engine | 273 | pass |
| gateway | 71 | pass |
| scheduler | 22 | pass |
| contracts | 16 | pass |
| dashboard XSS (`npm run test:xss`) | 2 | pass |
| cross-tenant isolation | 21 | pass |

384 tests in `npm test` (plus 21 in `test:cross-tenant`), 0 failures (21 cross-tenant tests run separately). Every fix below has at least one regression test, and the browser flows
(`scripts/portal-owner-flow.ts`, `portal-team-flow.ts`, `portal-faq-flow.ts`) report no console
errors and no layout problems against a booted engine.

## Money and price honesty

- A service with no price saved was quoted as **free** — both in the prompt the model reads and
  in the clinic FAQ the portal generates from the price list. Now says "السعر مش محدد" /
  "price not set", with the exact sentence pinned in the prompt so a small model cannot reword it.
- `undefined EGP` and `undefined: ٣٠٠` could reach a patient. Fixed at the formatter.
- One null row in `price_list`, `doctors`, `holidays` or `breaks` made `renderClinicFacts` throw,
  which silently dropped the whole facts block and left the model with a minimal prompt. Null
  rows are now skipped instead of blanking the clinic's facts.

## Clinic configuration and time edges

- A clinic whose hours read 22:00 → 02:00 was told it was "fully booked" all day. There is now an
  `hours_unusable` closed reason; saving such hours returns 400 with a readable bilingual
  explanation, and the dashboard alert shows the server's message instead of a generic failure.
- Cairo's midnight DST gap (a wall-clock time that does not exist on the spring-forward night)
  was accepted by `isWallClockValid`. The validator now probes the timezone offsets ±36h.
- Services entered as a plain string list were dropped from the Arabic prompt.

## Conversation behaviour

- A patient who complained twice got an apology loop. `escalateRepeatedComplaint` in `guards.ts`
  now gives the clinic's number instead of a third apology.
- Inbound patient text had no length limit before it reached the prompt (WhatsApp allows 4,096
  characters, re-sent on every turn of an 8-message window). `clipInboundText` keeps the first
  700 and last 250 characters, so the greeting and the ask both survive.

## Portal on a phone

- **The portal had no phone layout at all.** A fixed 256px sidebar left 134px of content and
  covered it; every screen was unreadable at 390x844 and 360x740; header actions forced the page
  to 594px; tap targets were 24–29px. The sidebar is now a drawer with a hamburger and a
  backdrop, the header stacks, content is full width, targets are 40px, and tables scroll inside
  their own box.
- Appointments became per-appointment cards below 768px (time, name, phone, doctor, status,
  stacked full-width actions); the empty state is no longer clipped; doctor and price inputs
  stack instead of clipping the second field.

## Portal assets

- Every page loaded `/qrcode.min.js`, which the engine proxied to the **gateway**. The engine has
  no copy of the library, so with no gateway (the documented local shape) every page logged a 502
  and the WhatsApp QR panel silently never drew a code. The engine now serves that path itself,
  answering with an empty script when no gateway is available, so the panel shows its
  "preparing session" state and the console stays clean.
- Inline SVG favicon on every page (the pages previously 404'd on `/favicon.ico`).

## Test and tooling additions

- `scripts/live-adversarial.ts` — 11 awkward-patient scenarios against a real model, paced at
  6.5 s per turn.
- `scripts/live-price-honesty.ts` — 10 price conversations.
- `scripts/mobile-sweep.ts` — every portal screen at 390x844 and 360x740.
- New tests: `price-honesty` (7), `settings-honesty` (3), `clinic-config` (+2), `guards` (+4),
  handover-queue scoping, post-restart takeover queue, `/qrcode.min.js` fallback.

## Still not verified here

Real WhatsApp delivery, a real server deployment, and two engine replicas are unverified. The
supported shape stays one engine process, one SQLite file, one gateway per number, as the README
says. The gateway-up QR path (a code actually drawn) is also unverified: what is verified is that
a page with no gateway no longer throws.

## Added at 10:11 (adversarial patient sweep on the real model)

Four more fixes from 11 adversarial scenarios (18 turns). See `FIXES-2026-12-09.md` for the
transcripts and reasoning.

- A confirmation could print the clinic address twice, once with Arabic-Indic digits and once
  with Latin digits, because the comparison did not fold numerals. Fixed in the shared normaliser.
- A day the patient named two turns earlier ("خليها بكرة") was forgotten when the next message
  was just their name, and the bot re-offered today's times. The rebuilt offer now looks at the
  last two patient turns for a date.
- A reply could say "تم تعديل الموعد" (your appointment has been changed) while still asking for
  the patient's name, i.e. before anything was booked. The claim is now stripped from that reply.
- Every prose answer from the provider cost two model requests instead of one (the accepted prose
  failed schema validation on a missing field and triggered the fallback model). Fixed; on a
  500-request daily free tier that roughly doubles the conversations a day can cover.

Test status at this build: typecheck clean; engine 199, gateway 66, scheduler 13, contracts 16 =
294, 0 failures; cross-tenant isolation 21/21.

## Added at 10:12 (tenant rotation, HTTP side)

- **Cross-tenant write closed.** `PATCH /api/portal/appointments/:id/status` and
  `.../:id/attendance` updated an appointment by id alone, with no clinic scope: any signed-in
  portal user could cancel, confirm or check in another clinic's patient. Both routes are now
  scoped to the caller's clinic (404 for another tenant's id), and `updateAppointmentAttendance`
  takes a clinic id. Covered by a rotation test that sweeps seven read routes and three write
  routes with another tenant's identifiers, plus a state assertion that the other clinic's
  appointment is untouched.
- Class 1 (restart survival) reached two consecutive clean rotations: a chat handed back to the
  bot after a restart is answered again (new test).

Test status at this build: typecheck clean; engine 202, gateway 66, scheduler 13, contracts 16 =
297, 0 failures; cross-tenant isolation 21/21.

## Added at 12:19 (tenant rotation outward, and the tone audit again)

- **Knowledge-base overwrite closed.** The upsert is keyed by a client-supplied id and did not
  check who owns the row, so one clinic could rewrite another clinic's answer (the row kept the
  original clinic, so the other clinic's bot would speak the attacker's words to its patients).
  An id belonging to another clinic is now refused with a 404.
- **"Where is the clinic?" always gets the address.** The tone audit caught the question
  "العيادة فين بالظبط؟ وفيه باركينج؟" answered with the parking answer only. A guard now appends
  the clinic's own address (Arabic or English) whenever the patient asks where and the reply
  omits it.
- Portal manual booking takes its clinic from the session rather than the request body. The auth
  middleware already refused a foreign `clinic_id`, so this is defence in depth, now pinned by a
  test that asserts the 403 and that nothing lands in the other clinic.

Test status at this build: typecheck clean; engine 207, gateway 66, scheduler 13, contracts 16 =
302, 0 failures; cross-tenant isolation 21/21. Browser flows (owner, team, FAQ) report no console
errors and no layout problems.

## Added at 16:20 (tenant rotation 5, and the real-model check)

- **Another clinic's reminders by appointment id.** `GET /api/portal/reminders?appointment_id=`
  now carries the caller's clinic.
- **The clinic list by email.** `/api/portal/user/clinics` and the `/select-clinic` page take the
  email from the session instead of the query string; a different address gets a 403 or a redirect
  to login.
- **First-run signup.** With `ALLOW_SELF_SERVE_SIGNUP=false` a fresh install had no way to create
  its first owner, so the first signup on an empty database is allowed and every later one is not.
- **Part-of-day offers.** An "evening" request answered with afternoon slots is now rebuilt from
  the clinic's evening openings (`sanitizeOfferedTimes` reads morning / afternoon / evening).

Test status at this build: typecheck clean; engine 220, gateway 66, scheduler 13, contracts 16 =
315, 0 failures; cross-tenant isolation 21/21; browser flows (owner, team, FAQ) clean with
`ALLOW_SELF_SERVE_SIGNUP=true` for the run.

## Unreleased

### Fixed
- `GET /api/clinics` returned every tenant's record to any signed-in clinic user; it now returns
  the caller's own clinics (all of them for the operator credential or a platform admin).
- The dashboard clinic switcher (`/dashboard`, `/portal/*`) listed every clinic on the platform;
  it now offers only the caller's clinics.
- `/qr` and `/qr.json` served the WhatsApp pairing QR without a session; both now require one.
- The gateway and scheduler now send `INTERNAL_API_TOKEN` on their engine/gateway calls
  (`/internal/clinic/:id`, `/internal/event`, `/internal/send`). Without it, a deployment with the
  token set answered every inbound message with "clinic not found" and dropped reminders.

### Security
- Portal tokens are accepted from the `Authorization` header or the `portal_token` cookie only;
  a token in the query string is ignored.
- Every portal request re-checks the account row, so disabling an account ends its session on the
  next call instead of when the token expires, and the role comes from the row.
- Portal login answers 429 after ten wrong passwords for one address in fifteen minutes.
- `/api/channels/status` and `/api/portal/channels/status` are one handler (the older path is an
  alias).

### Fixed (install)
- A fresh install now offers the signup form while no account exists, instead of telling the buyer
  to ask an operator who does not exist yet.
- `.env.example` gives `ENGINE_URL` as a base URL; the gateway appends the route, so the previous
  value produced `/internal/event/internal/event` (404) on a manual install.
- `scripts/backup-db.ts` backs the database up from inside the engine container; the engine image
  now ships `scripts/`. `DEPLOYMENT.md` and `README.md` point the QR step at the portal's Channels
  page, because the gateway's own `/qr` needs the internal token.

## 2026-12-10 (morning) — a patient reads a date, not a machine date

Ahmed's call, relayed at 2:00am: every patient-facing date becomes «السبت 8 أغسطس» with Western
digits, English mirrored, one helper.

### Added
- `services/engine/src/dateLabel.ts`: `dateLabel(naiveIso, lang, nowNaive?)`. Dependency-free, so
  the pure conversation module can import it. «اليوم» / «بكرة» when the caller passes the clinic
  clock. Unparseable input is handed back unchanged.
- `test/date-label.test.ts` (7 tests) and `test/no-raw-date.test.ts` (3 tests). The guard fails if
  any engine file interpolates a sliced date into a string (a CSV file name is excluded by line,
  not by loosening the pattern), and renders the reply builders the engine owns to scan them.
- `services/engine/src/hoursHealth.ts` + `test/hours-health.test.ts` (3 tests): the engine now
  re-checks every clinic's hours at boot, clinic level and doctor override level, and logs a loud
  warning naming the clinic, the doctor, the day and both times for any window that can never
  produce a slot. This is how a row written straight into the database (bypassing the portal
  validator) stops being a silent empty evening. No portal UI change.
- A conflict the patient caused themselves is no longer blamed on another patient: the
  conversation asks whether the patient already holds that exact slot and, if so, names their
  appointment and offers cancel / move / keep. The genuine lost-race wording is unchanged.

### Fixed
- The booking confirmation, the booking-details block, the cancel confirmation and prompt, the
  reschedule confirmation and done message, the expired-appointment notice, the "nothing is booked
  yet" reply, the closed-day answer and the offered-times note all showed a raw `YYYY-MM-DD`.
- `flows.ts` closed-day answer read «أقرب يوم متاح السبت 2026-08-08»; it now reads «السبت 8 أغسطس».
  Caught by the new guard on its first run.
- `flows.ts` offered-times note read «أقرب مواعيد متاحة يوم 2026-12-12». Caught live, in a real
  conversation, because the date reached the message through a variable and the static scan could
  not see it. Both are now covered by tests.

### Known, not changed (reported)
- After a slot is on the table, the model re-anchors to today and says «متاح اليوم» for a slot that
  is two days out, and the confirm question it produces carries no date at all. Engine-side prompt
  work; patient-visible, so it waits for approval.
- Cross-midnight slot generation: patch written and tested, not applied
  (`/downloads/hagz-patches/hagz-cross-midnight-patch-2026-12-10-ae3c63ff9244.patch`).
