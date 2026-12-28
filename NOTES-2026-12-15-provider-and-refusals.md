# 2026-12-15 — provider fallback, prompt trim, held requests, refused times (open)

## Fixed this round (all in the archive `hagz-prompt-rules-2026-12-15.zip`, sha256 c32138ea…)

1. **Provider failures.** `src/llm.ts`: a timeout or dropped connection is retried with backoff inside
   the turn budget (before, the first timeout ended the turn); `finish_reason === "length"` is read
   and the completion retried once with a doubled `max_tokens` (600 → 1200); every completion logs
   provider, model, promptTokens, completionTokens, maxTokens, finishReason, attempt.
   `LLM_PRIMARY_TIMEOUT_MS` caps the primary attempt.
2. **Fallback text.** `src/handoff.ts` `transientReply()` now says the message is saved, the clinic
   replies here, and the booking will be carried on. No technical wording, no "send it again".
3. **Prompt trim (Arabic branch).** The per-period full slot list (marked "internal verification
   data", and forbidden for the model to print) is no longer sent; the multi-day slot context went
   from 4 days to 2. Measured with `scripts/provider-load.ts`: **4,049 → 3,132 prompt tokens** per
   booking turn (Arabic). **English has not been measured since the trim** — its slot section is a
   separate branch (`==== Available Slots Today ====`, up to 15 slot lines).
4. **A held, patient-named request survives a re-ask.** `src/server.ts`: the held slot's day wins
   when the message names no day; `Conversation.clearChoice()` refuses to clear a `named` choice for
   a message that names no time and no day, and writes `[choice] clear-refused`; a named choice that
   is still free answers the re-ask instead of a fresh ladder. Tests:
   `test/round70-held-request-survives.test.ts` (ar + en), round59 green again.
5. **Prompt rules 16 and 23** (`src/prompts/ar.md`; en.md rules 12 and 8): the model is no longer
   told to pick the first time or the first doctor on a bare yes. `test/prompt-no-autoselect.test.ts`
   is the tripwire.

## OPEN — do these first

### A. round65 `refused-time-stays-refused` is red (a patient is booked into a refused slot)
Reproduced on a fresh extraction of the archive, 3/3 standalone, both languages:
- AR: `the refused time is not held: {"start_at":"2026-12-16T18:00:00","end_at":"2026-12-16T18:30:00"}`
- EN: a confirmed row at `2026-12-16T18:00` with the reply "Your appointment is booked with Dr. سامي,
  tomorrow at 6:00 PM."

Mechanism: the test offers a slot off the clinic's 30-minute grid (18:00 → 18:00:30). The engine
refuses it out loud (the `writeRefusal`-style builder around `src/server.ts:4440-4490` produces «معلش،
مش هقدر أحجز …») but **records nothing**. On the name turn the model's slot is normalised to
18:00-18:30 and held, then booked.

Fix shape:
1. Persist the refusal in the conversation context (remember `persistConversation` writes a fixed
   field whitelist — a field kept only on the object dies on restart). Suggest
   `context.refusedTimes: Array<{ day: string; hhmm: string }>`.
2. Write it wherever the refusal is spoken, and in the named-time path that refuses.
3. Refuse to hold **or** commit a time in `refusedTimes`; clear an entry only when the clinic's
   availability genuinely changes for that day (same rule as the offer list).
4. Trace it: `[choice] hold-refused` (add the event to `src/choiceTrace.ts`).
5. Keep round65 as the red case; add the English row assertion too.

### B. English token measurement
Give Arabic and English numbers separately, from `scripts/provider-load.ts`, with the per-section
breakdown per language. The English slot branch is a different code path from the Arabic one.

### C. Persona audit (nothing deleted)
Second pass done for rules 1, 14, 18, 22, 26. Remaining unclear: 2, 3, 9, 10, 28. Deletions only
after the parent has seen the table.

## Traps to remember

- **`/tmp/rt.sh` hardcodes `cd /home/sandbox/hagz/services/engine`.** Every "archive" suite run
  reported tonight actually ran the working tree. Run the suite from the extraction's own directory
  and say which directory it ran in.
- round65 passed inside the 61-file batch at 21:28 and fails standalone at 21:33 on the same tree, so
  at least one of these files is order- or time-dependent. Do not treat a green batch as proof.
- No provider key in this environment: every failure figure from `provider-load.ts` is injected by a
  stub, not a real provider measurement.

## OPEN — added 21:39, after the refused-time work (parent's order)

### D. A provider failure on the booking path must not hand the patient to the clinic
Live: a 429 on the time turn, then «اسمي سارة» was answered with the handoff line, the booking was
gone, and the follow-up «تمام» got the same handoff. Two things are wrong: (a) the booking state must
survive the failed turn and the next message must continue it (proved elsewhere: «2» resolved after
two glitched turns), and (b) a provider failure is not a handoff — it is ours. Route a transient
failure on the booking path to "ask the patient to continue" or complete from the record without the
model, never to `transientReply`'s staff promise. Look at `serveBookingRequestWhileModelDown`
(`src/server.ts`), the `wasGlitchReply`/`isTransientEscalate` split in `src/handoff.ts`, and the
handoff decision after the turn. Test: a stub that 429s on the time turn, then the name turn must
still book (or ask to continue), with no staff row written.

### E. The model's own prose must not state the wrong day
Live: «موعد الساعة 10:00 صباحاً متاح اليوم بكل سرور» for a slot on 16 December, sent as-is. Same
class as the «النهاردة» bug, but in the model's sentence. Extend the claim guard
(`stripUnclaimedChoice` / `heldTimeAsk` in `src/flows.ts`, where the claim check runs) to day words:
if the reply says اليوم/النهاردة/بكرة and the recorded slot's date does not match, the sentence is not
sent — replace it with the engine's own line for that slot. Test both directions (correct day passes,
wrong day is rewritten).

### F. Negative result to keep
With the rewritten rule 16, the verifier captured the raw model output on a vague «أي وقت» turn and
the model still chose «9:00 صباحاً» in its own words. The prompt rewrite did not change model
behaviour; the engine guard carries it. Never rely on prompt wording where a wrong output would reach
a patient.

### G. c7 — the offer WIDENED between the offer and the yes (added 21:40, parent: position 2)
Live, Arabic, exact turns:
  T3 «أي وقت»      → engine: «أقرب ميعاد متاح 9:00 صباحاً. تحب أحجزهولك؟»   (one time offered)
  T4 «اسمي علي»    → engine: «تحب أنهي وقت؟ عندي 9:00 صباحاً، 9:30 صباحاً، 10:30 صباحاً.»  (one became three)
  T5 «أيوه»        → booked 9:00, the first of the three.
The raw model at T4 tried to commit 09:00; the engine refused it correctly and then re-asked with a
widened list, and the bare yes to that list was taken as the first. So the widening is the engine's
own writer, not the model's.
Rule: an affirmation may only complete a SINGLE offered time that was on screen at the moment of the
yes. If the engine re-asks with a list, a bare yes asks which one. A list that grows is as dangerous
as one that shrinks.
Work: find the writer that replaced the single offer with three (start at the name-turn path around
`src/server.ts:5150-5190` and `askWhichTimeReply` in `src/server.ts:2540-2570`), make it keep the
single offer when one is live and unaffirmed, and red-test c7's exact sequence: one offer → name turn
that must not widen → bare yes books nothing.

## OPEN after the c7-live fixture (22:40)

From c7-live-c5-build.txt (verbatim transcript in /downloads):
- **Fixed**: when the model returns book-something with one of the offered times and the reply names
  only that time, the stored offer list is narrowed to it (server.ts, the guard block after
  stripUnclaimedChoice). Fixture: test/shown-equals-stored.test.ts case "c7 live", with the model's
  exact payload and sentence.
- **FIXED - booking claim**: an unconditional last gate now checks the appointment row, not the
  action (the earlier guard sat inside an `action === "reply"` branch, so a model answering
  book-something walked past it). Asserted in the c7 live fixture; red before, green after.
- **OPEN - the loop**: turns 4 and 5. Measured in the fixture: with the store holding one time
  (09:00), the NAME turn re-asks with a freshly computed list of three («تحب أنهي وقت؟ عندي 9:00،
  9:30، 10:00») - so the re-ask is not reading the stored list at all. Fix there (the name-turn
  re-ask path around server.ts:5375-5420 / askWhichTimeReply), then assert turns 4 and 5.
- **FIXED - period narrowing**: the choke point now narrows the store to whatever subset the reply
  printed (one time or a period's two), so the period case is asserted in the fixture and green.

## OPEN — 23:54, from the last live conversations (parent's first items for the morning)

### c10 — shown-versus-stored on a FAILED turn
The model call failed on the turn where the patient said «بكرة الساعة 6 مساءً». The engine recorded
18:00 as a named choice, but the patient was shown «تحب أنهي وقت؟ عندي 9:00، 9:30، 10:00» — a list
that does not contain the time just accepted. The booking later landed at 6 PM, so the outcome was
right and the message was wrong. Rule: if the engine accepts a time from the patient's message, the
reply says so («تمام، 6 مساءً بكرة. اسمك إيه؟»); a failed model call is not a reason to answer with a
different list than the one you acted on. Extend test/shown-equals-stored.test.ts to the failure path
(a stub that 429s on the turn where the time is named), not just the healthy one.

### c11 — a taken time silently ignored
Patient names 6 PM, already booked. Reply: the same morning three, nothing saying 6 PM is taken,
nothing recorded, and the identical sentence repeated on the name turn, the doctor question and the
bare «أيوه» — three times, nothing booked. The t62 build said «الساعة 6:00 مساءً محجوزة» for the same
input; that acknowledgement is not reached on this path now. Rule: say the named time is unavailable
in the engine's own words before offering anything else, and never repeat the same question verbatim
a third time.

### Also fixed at 23:52 (before those arrived)
An hour with no am/pm is ambiguous, not absent: «Can I book tomorrow at 5?» and «الساعة 5» now ask
which half of the day and hold/book nothing (server.ts ambiguousHour, before any slot resolution).
test/round76-ambiguous-hour.test.ts is red with the guard disabled, green with it.

## MIDNIGHT BOUNDARY (00:00, 16 Dec) — four test files flip without a code change
At 23:58 on 15 Dec these were green; at 00:01 on 16 Dec they fail, standalone and in a batch, with no
code change in between:
  test/round38-attendance-notices.test.ts
  test/round54-name-loop-exit.test.ts
  test/round65-refused-time-stays-refused.test.ts
  test/round68-arabic-states.test.ts
Same class as round65 flipping at 21:28 -> 21:33 earlier tonight. The tests compute `tomorrow()` at
start and then drive day-relative messages («بكرة», a clock time with no day), so the day they mean and
the day the engine resolves diverge around midnight. Example: round65's off-grid case now answers
«معلش، مش هقدر أحجز 6:15 مساءً … يوم الخميس 17 ديسمبر عندي 9:00 صباحاً…» where at 23:58 it named the
grid slot. Next step: make those fixtures pin an absolute date (pass `now` or build the message from
the same `day` the assertion uses), then re-run at both sides of midnight. Do not "fix" the engine
until that is done: the engine may be right and the fixtures wrong.

## Ambiguous hour (done 23:59)
An hour with no am/pm is not absent. ambiguousHour() in server.ts, before any slot resolution, and only
when no offer list is live (with a list up, a bare number is the patient choosing from it):
- both readings bookable -> ask which half of the day, hold nothing, book nothing;
- only one bookable -> mark the hour as that one in place («at 5» in a 09:00-21:00 clinic is 17:00) so
  the patient's hour is honoured instead of being replaced by the morning's first three.
test/round76-ambiguous-hour.test.ts: three cases (English one-reading, Arabic one-reading, both
readings asked back).

### Midnight boundary, diagnosed precisely (00:02)
round68 case 8 is the clearest: the patient says «عايز كشف أسنان الأربع الساعة 5:30 مساءً». At 23:58 on
Tuesday 15 Dec the fixture's expected Wednesday is 16 Dec (the next one) and the engine agrees. At
00:01 on Wednesday 16 Dec the engine answers «هحجزلك الأربعاء 16 ديسمبر» - today - while the fixture
still expects 2026-12-23. Both readings are defensible; what changed is the wall clock, not the code.
So the family is: fixtures that (a) compute tomorrow()/next-weekday at start and (b) drive messages
with relative day words. Fix by pinning the engine's notion of now per test (an injectable clock, or a
`now` option threaded to the resolvers the fixtures use), not by weakening the day assertions.

Morning order (parent, 00:02): c10 and c11 (failure-path drift) -> the loop item -> clock pinning plus
a suite run near midnight -> English token isolation. My hour-ambiguity change is approved as written
(clinic-aware; ask only when both readings are bookable).

## Named-time family — ATTEMPTED AND REVERTED (2026-12-16 08:31)
Tried the parent's rule as an early engine branch: when the patient's own message names a day and a
clock time not in the current offer list, resolve it against the clinic and answer in the engine's
words (free -> hold + say the time back; taken -> say so first; outside hours -> refuse).
Two versions, both reverted:
- broad (day from message or history or context): broke test/book.e2e.test.ts,
  test/escalate-after-glitch.test.ts, test/legit-booking-path.test.ts and the c7 live fixture.
- narrow (explicit day in the message only): still broke book.e2e and escalate-after-glitch.
Root cause of the breakage, not yet confirmed: the branch answers before the model and skips whatever
those tests rely on (name/service collection, escalate-after-glitch handling, the duplicate-line rules).
The design is sound; the placement is wrong. Next attempt should hook the RESOLUTION, not the turn:
make the offer-list writer accept a patient-named time that the clinic can serve (so it enters the set
the reply and the store share) and let the existing flow produce the sentence, instead of returning
early with a hand-written line.
Evidence to reuse: the four live reds in the parent's message, and the reverted branch's behaviour
(«تمام، … متاحة. اسم حضرتك إيه؟» / «… محجوز، وأقرب مواعيد عندي …»), which is the wording the pilot needs.

## Resolution hook — second attempt, also reverted (08:35)
Tried the parent's suggested shape: no early return, just let a patient-named time that the clinic can
serve enter the offer set + proposedSlot before the model call, so the existing flow writes the
sentence. book.e2e, legit-booking-path, shown-equals-stored, round59, round72, round73 and round76 all
stayed green; test/escalate-after-glitch.test.ts went red (the glitch turn answered with a time
question instead of the honest line). Added a `lastWasGlitch` guard to skip the hook right after a
failure - still red. Reverted; the tree is back to the build sent at 08:34
(hagz-shown-store-2026-12-16, sha256 94cadc84…).
Next idea, not tried: the hook may be landing after the point where the turn already decided its
reply shape. Look for where the offer set is built for the turn (`multiDaySlots` / the offered list
written at ~4429) and merge the patient's named time THERE, before any reply is produced, so the model
and the guards both see it from the start.

## Clock pinning — plan (parent's first item, 08:34)
The engine reads `new Date()` inside nowNaiveInZone()/todayInZone(); no `now` is threaded from the
tests. Plan: add an optional `now` to the two zone helpers and to the resolvers the fixtures touch
(statedClockTime's callers, carriedRequestDay, listAvailableSlots already takes ListOptions.now), read
it from a module-level clock that a test can set once (`setEngineNow(date)`), and have the fixtures
call it at the top with the date they assert on. Then the three files (round54, round65, round68) stop
depending on when they run. The near-midnight suite run belongs in scripts/suite.sh as an option that
sets that clock to 23:59 and 00:01 for a chosen file list.
