# Hagz: project brief for a new agent

Last updated 16 December 2026. Owner: Ahmed Hassan, Cairo. Current state: pre-pilot, one known defect family, WhatsApp delivery not yet working.

This brief is written so that an agent with no prior context can start work on the project. Read it in order.

## 1. What Hagz is

Hagz (حجز) is a multi-tenant WhatsApp AI front desk for clinics. It answers patients on the clinic's own WhatsApp number, answers questions from the clinic's own data (services, prices, doctors, hours, holidays, FAQs), and books, reschedules and cancels appointments. Clinic staff work in a web dashboard. The bot speaks Egyptian Arabic and English, and understands Franco-Arabic patient writing ("3ayez a7gez").

Ahmed runs it himself as a monthly clinic subscription, with a working figure of about 499 EGP per month per clinic that is not yet decided. It is not for sale and must never be described with sale framing: he corrected that twice. The repository is named Hagz-Ai-Front-Desk.

Two product rules that come from him directly and that a new agent will otherwise break:

- The bot is the clinic's number. It must never tell a patient to contact the clinic or give a clinic phone number.
- It behaves like a good human receptionist: no medical advice (medical questions go to the doctor, booking continues), price appears only in the booking confirmation, no sales tone, never invents a name, a time, a reason or an address.

## 2. Architecture as it actually is

TypeScript monorepo on Node, one SQLite database per install, single writer. One engine process serves every clinic, with data separated per clinic id and tenant isolation tested. Services live under `services/` and shared packages under `packages/`; the test harness and build scripts are under `scripts/`.

- **Gateway**: the WhatsApp transport. Two paths exist. The official one is the WhatsApp Cloud API (webhook with signature verification, one number per clinic). The unofficial one is whatsapp-web.js over a QR-linked session, kept as an option for clinics that will not register with Meta, with a ban warning attached. The gateway downloads inbound media, transcribes voice notes with Whisper, and passes text to the engine. There is no vision model: a patient photo triggers a staff alert and a reassuring reply.
- **Engine**: the conversation itself. `conversation.ts` holds the state machine (greeting, service, doctor, day, time, name, confirmation). `server.ts` holds the HTTP surface and the write paths (`commitBooking`, `persistConversation`, which persists a fixed whitelist of context fields). `booking.ts` holds availability and slot math including timezone handling (`todayInZone`, `nowNaiveInZone`). `llm.ts` holds the model client and prompt assembly, with persona files `ar.md` and `en.md`. `guards.ts` and `flows.ts` hold deterministic corrections.
- **Scheduler**: reminders, retry policy, per clinic.
- **Portal**: the clinic dashboard. Appointments, doctors with per-doctor hours, days off, holidays and breaks, services and prices, clinic FAQs the doctor writes himself, receptionist accounts scoped to their clinic, an unanswered-message counter, a manual reply queue with a 24-hour window timer, a usage meter, new-booking alerts, and 90-day deletion of conversation data.

**The division of labour between the model and the engine is the core rule of the codebase.** The model converses: it phrases replies and understands free-form patient speech. The engine decides what is written. A booking row can only come from the patient's own message or from an affirmation of exactly one offered time. Availability comes from the database, never from model prose. What the reply prints must equal what the database stores, asserted as set equality. Guards rewrite the model when it invents a name or a time, misstates the day (اليوم, بكرة, النهاردة), claims a booking with no row behind it, adds a reason the clinic data cannot support, tells the patient to contact the clinic, gives medical advice, or drifts into sales tone.

A conversation turn: inbound webhook (or QR session) to gateway to engine to one state machine step, which calls the model with the persona, the clinic data and the current offer set; reply guards run; an optional write happens (booking, reminder); the reply leaves through the same transport. A model failure never silences the bot and never hands the patient to staff: the state survives the failed turn and the next message continues it. Emergencies hand off immediately.

Cost, measured on the real model: about $0.0015 per reply, roughly $11 per month for a busy clinic of 40 patients a day on the larger model.

## 3. What is built and verified, and what is known broken

**Verified on the last build (16 December).** The suite is 135 test files across engine, gateway, scheduler, contracts, cross-tenant, xss and isolation; the last extraction gave 134 pass and one red, in the family below. On the real model over real WhatsApp, the last full live set was 15 conversations, 66 turns and 11 bookings with correct dates and zero handoff lines. Also verified: booking integrity on the shapes that used to fail, shown-equals-stored, survival of provider failures, day-word and booking-claim guards, ambiguous-hour handling, clinic-data service answers, 50 clinics racing for one slot with no duplicate bookings, a security review that closed an auth bypass, stored XSS and cross-clinic leaks (SQL injection and tenant isolation confirmed by an independent reviewer), clean install and backup/restore.

**Known broken, and it matters which kind of broken.**

1. **The named-time family (the one postponed defect).** When a patient names a specific clock time that is not in the engine's current offer list, the reply can show a different list than the one the engine acted on, or act on a time the reply never mentioned. In practice a named time can vanish or be refused. It costs bookings on that shape. Three placements were tried and reverted, each of which turned core booking tests red. The diagnosis is that the named time has to be part of the turn's state before the turn decides what it is: this is a refactor of how the offer set is built, not another guard. It is decided as post-pilot work. Do not attempt a fourth guard.
2. **Two clock-entangled fixtures** (`round65`, `round68`) compute "tomorrow" when they start, so a suite run near midnight is not trustworthy until they are pinned.
3. **English prompt weight.** An English turn carries about 4,750 prompt tokens against Arabic's 3,400, because the English persona file is sent almost verbatim while the Arabic prompt is composed. Not fixed.
4. **The reminder gap.** A reminder to a patient who has not written in the last 24 hours is refused today. Anything outside that 24-hour window must be a Meta-approved template. The plumbing exists behind a flag and the portal shows rejected reminders in red, but no template has been submitted, so reminders beyond 24 hours do not work yet. Do not promise reminders to a clinic.
5. **Cloud API has never carried a real message end to end.** Sending is accepted and then fails at delivery (section 5). Receiving is unproven: the app is not subscribed to the message webhook and there is no public endpoint yet.
6. **Single server only.** SQLite's single writer plus in-memory conversation state mean two instances would double-reply.
7. **A second real phone test** was deferred by Ahmed, and he rejects simulated numbers as a substitute.
8. **Patient copy quality** is still being hunted. His bar is "close to a human receptionist", and he judges the replies himself.

## 4. The engineering rules the project runs on

These are not preferences. A new agent that skips them will produce work that gets thrown away.

- **Red first.** Write a test that fails on the current build for the reason you claim, then fix the cause.
- **Never edit a failing test to make it pass.** A test may be rewritten only when it encodes the wrong behaviour, deliberately, with the reason recorded and its other assertions kept. This has happened legitimately: ten tests encoded "a bare yes books the first offered time", which is wrong behaviour.
- **Numbers come from an extraction, not a working tree.** Build an archive, record its sha256, extract it, `npm ci`, `npm run build`, then run `scripts/suite.sh`, which prints the working directory and a tree digest and refuses to run against a working tree. A green working tree is not evidence.
- **An independent verifier confirms every claim.** Whoever fixes does not verify. An item closes only when someone else reproduces it, ideally with their own test file, and a disagreement between implementer and verifier is reported, not smoothed over.
- **Never report a fix that was not reproduced.** Live behaviour outranks the harness. The harness runs a stub model, so any provider failure rate taken from it is fiction.
- **Accepted is not delivered.** For WhatsApp, an API 200 means accepted. Only a delivery status or the patient's phone is evidence.

## 5. Meta and WhatsApp constraints as they stand

- The project's own Meta account has an app, a business portfolio, a WhatsApp Business Account and a free test number. The test number is registered, CONNECTED, quality GREEN, WABA ACTIVE.
- **Nothing is delivered.** A send is accepted and then fails at delivery with error 131031, Business Account locked. Ahmed confirmed nothing arrives on his phone.
- Meta's health status names three reasons: 141006, an error with the payment method, which blocks business-initiated conversations; 141010, the business has not passed business verification; 131000, the business profile is incomplete (Legal Name, Country, Website).
- **Consequences.** Any business-initiated message, including every reminder, needs a working payment method, and on this account business verification too. Ahmed has no commercial register, so verification is a genuine obstacle, not paperwork.
- **Limits.** The starting messaging limit is 250 business-initiated conversations per rolling 24 hours, set at business portfolio level. Replies inside the 24-hour customer service window do not count toward it and need no template.
- **Templates.** Any message outside that window must be a pre-approved template, so reminders need template work in the code rather than free text.
- The Graph API is on v26.0; v21 retires in January 2027.
- The app is not subscribed to the message webhook. Receiving needs a public HTTPS endpoint plus a subscription to the messages field.
- **Pilot model under consideration:** each clinic opens and verifies its own Meta business account, adds its own payment method and card, and hands over a token. Verification and billing then sit with the clinic rather than with Ahmed. Research on 15 December put that route at about $12 per month in Meta fees with no tax card needed for reply-only use. Treat "reply only needs no verification" as unproven until it is seen on a fresh clinic account: the 16 December health status on Ahmed's own account names verification as blocking.

## 6. What is left before a clinic pilot, in order

1. **A clinic.** This is the real blocker and nothing else substitutes for it.
2. **A WhatsApp route that can actually deliver.** Either finish the clinic-owned account route (profile fields, payment method, verification if it is still required, webhook subscription) or find a working account another way. Until a message reaches a real phone, the WhatsApp side is unproven.
3. **A public server with HTTPS** for the webhook, plus a paid model key. Ahmed pays for hosting and the API last, once he is satisfied the project is finished.
4. **Template work for reminders beyond 24 hours**, then one real reminder received on a real phone.
5. **Re-verify the suite on the build that ships**, and quote the verifier's number rather than the implementer's.
6. **Post-pilot, decided but not urgent:** the named-time refactor, pinning the two fixtures, composing the English prompt the way Arabic is composed.

## 7. Access: what a new agent needs, and what the wider grants expose

What an agent needs to be useful is the code archive and the project state: this brief, the pilot-readiness note, the working notes, and the latest zip. That is enough to read the code, run the suite and work on the defects.

The code is not on GitHub in usable form. The last push to the repository was 25 November, and that snapshot has a broken gateway build, a demo-login backdoor and unauthenticated debug and QR routes. The real code is a zip built from the current tree and handed over directly. Give a new agent the zip, not the repository.

Google access is a different scale of exposure. The Gmail account behind this project also receives password resets and one-time codes for his Meta and Fiverr accounts and holds every email he has, so access to it is access to those accounts, not just to Hagz material. GitHub access gives the stale repository and the ability to push to it. Neither is needed to work on Hagz from a zip.

That is his decision to make. The point worth stating plainly is the difference in scope between "the Hagz zip" and "my Google account".
