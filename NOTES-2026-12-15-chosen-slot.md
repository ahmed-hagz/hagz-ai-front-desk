# Chosen-slot record — done (2026-12-15)

Built from `hagz-final9-2026-12-15-0bd65016.zip` (sha256 verified `de34ad8f…abc5c`).
Pristine copy for comparison: `/home/sandbox/hagz-base`.

## The rule

A booking is written only for a time the patient chose: a time they named in their own message, or
the one time the engine put on the table that they then agreed to. A bare yes to a list of times
asks which one; a name never chooses a time.

## The wiring fault (why three attempts failed)

`persistConversation` writes a fixed whitelist of context fields, so anything kept only in the
process was dropped on every restart, resume and next-turn commit. The record now lives in that
whitelist, and `commitBooking` refuses anything that is not the recorded choice or a time the
patient typed.

## What changed

- `conversation.ts`: `ConversationContext.chosenSlot` (`{start_at, end_at, source:"named"|"affirmed"}`),
  `recordChoice()`, `clearChoice()`, `choiceSourceFor()`, `messageNamesClock()` (reads both 12h and
  24h spellings: «15:00» and «3 العصر»). `Conversation.handle` records at every point the machine
  accepts a slot, including when the model proposes a time the patient named. The "model claimed a
  booking" failsafe only makes a recorded choice true.
- `server.ts`:
  - `persistConversation` persists `chosenSlot` — the wiring fix.
  - `commitBooking` throws `SlotChoiceRequiredError` (see `errors.ts`) unless the recorded choice
    matches the slot or the patient's own messages name that clock time; it clears the record once
    the write lands.
  - `bareYesPick` books an offered time only when exactly one was offered.
  - `bareYesChoice` takes `lastBotText`: a held slot with no list on the table is the choice; a list
    is not.
  - The yes-path asks "which time?" over a list (`askWhichTimeReply`) in both languages.
  - The name turn commits only a chosen time, otherwise asks which.
  - A patient who writes a time with minutes is held, recorded and asked for the name (or, when the
    clinic has more than one service, the service first); a time they named that has gone since is
    answered about that time, not about a time the model picked.
  - Holds (stated time, affirmed slot, model-down resume) record the choice they hold; fresh lists
    and re-offers clear it.
  - `handleTextMessage` turns `SlotChoiceRequiredError` into the "which time?" question.

## The failure path that produced the wrong booking (2026-12-15, verifier)

The patient typed their choice ("9:30 AM works"), the model failed on that turn, and the engine fell
back to holding the first alternative the bot had printed; the name that arrived next completed it.

Fix: `serveBookingRequestWhileModelDown` now runs the same "did the patient name a time?" resolution
the healthy path uses. A time they name that the engine offered is held and recorded as `named`; a
message that names no time holds nothing, and the printed alternatives are never a source of a held
or chosen time. Separately, the yes-path no longer lets a *hold* become a booking: the name completes
only a slot that is the recorded choice (`heldSlot` requires `chosenSlot`), and `Conversation.handle`
records an affirmation only when the bot's previous reply named exactly one time.

`round66` now carries the verifier's exact sequence: the choice turn forced to the glitch line, the
name after it, and 9:30 — the patient's own words — is what is written. A second case covers a
failed turn that names nothing: nothing is held and nothing is written.

## Model-up yes turn (2026-12-15, second verifier round)

Live: the bot printed three times, the patient said "yes book it anyway", the model picked one of
them and the name wrote it. Every commit site in `Conversation.handle` now goes through
`patientChose()`: the patient's own words, or an affirmation (`patientAccepted`) of the ONE time the
bot had printed in the reply the patient is answering. A reply that printed several times, and a
turn that is a name rather than a yes, never commit. Together with the model-down path and the
`heldSlot` requirement this closes both the model-up and model-down shapes.

Deterministic proof: round66's last case drives the state machine directly — the bot printed three
times, the model knows the name so the engine asks the confirm question, the model then proposes
6:00 PM again while the patient only answers with their name. It fails on 80f2cfdc (commit called
with 18:00) and passes here (no commit). Every commit site now requires the patient's own words or
an affirmation of the single time the bot printed in the reply they are answering; text the model
generates is never a source of a held or written time.

## The seam left open on bfd1744a (2026-12-15, third verifier round)

`commitBooking` accepted, besides the record, any clock time found in the patient's last ten messages.
That let an older turn's time stand in for a choice. It now accepts only the record, or a time in the
message being handled. The engine suite stays green with that narrowing.

I could not build an HTTP-layer fixture that fails on bfd1744a: every shape I tried (model confirming
sentence on the yes turn, model asking "6:00, 6:30 or 7:00?", model claiming the booking on the name
turn) passes on both trees. So the live escape is still unreproduced here; the inventory of commit
sites is in the report rather than resolved.

## The choice trace (2026-12-15, for the live run)

`services/engine/src/choiceTrace.ts`, one JSON line per event on stderr, greppable:

  [choice] turn-start     what the record held BEFORE the turn wrote anything, plus the held slot and
                          the printed offer list and the patient's message
  [choice] write          every write to the record: slot, source (named / affirmed), the caller, the
                          patient's message, and what the record held before
  [choice] commit-ok      commitBooking allowed it, with the record and the caller
  [choice] commit-refused commitBooking refused it, with the record and the caller
  [choice] clear          the record was dropped (a fresh list, a re-offer, a used choice)

On by default so a build sent for a live run carries the evidence. Off with HAGZ_CHOICE_TRACE=0.
Caller is the first stack frame outside the trace, which names the function that wrote or committed.

## Proven

- `round66-a-name-never-confirms-a-time` is now the live shape in both languages: 5:30 taken, the
  model proposes the first alternative, "book it anyway", then a name — nothing is booked, the
  patient is asked which time, and when they answer 9:30 (Arabic) that is what is written.
- Engine suite, the verifier's command `npm test --workspace @ai-front-desk/engine`: 765 tests,
  765 pass, 0 fail on this tree.
- contracts 33, gateway 112, scheduler 36, isolation 4, cross-tenant 22, xss 2: all green.
- `scripts/e2e-real.ts` three consecutive runs, 8/8 each, all outbound in a chat that wrote in,
  every message logged with its recipient — with `E2E_LLM=stub`: no model key exists in this
  environment, so the real-model run is still to do.

## Round 4 (2026-12-15, after the verifier's trace on 53fa2cec)

The trace showed the name turn writing the model's slot with an empty patient message, labelled
"named"/"from patient's words". The mechanism, not the guard, was wrong. Four properties now hold:

1. `recordChoice` (both the server helper and `Conversation.recordChoice`) takes the patient's
   message for the turn. `named` needs the message to carry that clock time; `affirmed` needs the
   message to be an affirmation. No message, no record. A refusal emits `[choice] write-refused`
   with the reason, so a caller that has a slot and no patient message is visible in the trace.
2. The name turn records nothing. It completes a record that already exists (`chosenSlot`) or asks
   which time. The old `patientNamedHeld` fallback (a time named on an earlier turn counting as the
   choice here) is gone.
3. Every caller now passes the patient's message: `holdStatedTimeForBooking`, the stated-time hold,
   the model-down path, the named-time block and the yes path.
4. A hold is written only where the patient's own words name the time, and the record is written on
   that turn — including the stated-time hold path, which used to hold anonymously.

Also fixed: a conversation persisted in state `welcome` was not resumed, so a choice recorded on the
first turn was dropped on the next one; a welcome conversation that still holds a choice, a hold or
an offer list is now resumed. And `sanitizeOfferedTimes` keeps the offer day the patient is choosing
from instead of falling back to today when their message names no day.

New deterministic test: `services/engine/test/round67-name-turn-records-nothing.test.ts`. It fails
on 53fa2cec ("the named time is recorded: undefined") and passes here.

## Round 5 (2026-12-15, verifier's Arabic runs)

The verifier's live Arabic runs never left state "welcome": three completed runs, no booking, not one
write or commit line. The offer list also still moved day in Arabic (turn 2 offeredDay 2026-12-16,
turn 3 offeredDay 2026-12-15). Both are now enforced where every writer passes, not in each reply
path, so the language cannot decide whether they hold:

- persistConversation: a conversation that holds a live offer list is in choosing_slot. It used to
  depend on which branch produced the list; the Arabic path printed lists and stayed in welcome, so
  the state machine never entered the flow and nothing could ever be committed. Trace:
  [choice] state-entered.
- persistConversation: the list a patient is choosing from keeps its day unless the patient names a
  day or asks what is free. Trace: [choice] offer-day-kept with kept and refused.

New tests: services/engine/test/round68-arabic-states.test.ts, five Arabic tests over the whole path
(state entry, the taken time re-offer, a bare «أيوه احجزه برضه», the name turn, a named time and its
commit, the day freeze). They pass here. They also pass on 4d8d7405: with stub model replies that
build already took the branches that set the state and the day, so these fixtures do not reproduce
the verifier's red. The trace lines above are the evidence that the new guards engage on the Arabic
shapes; the real-model reproduction still needs a model key.

## Round 6 (2026-12-15, the frozen label over moving times)

Two defects from the live Arabic runs on 98024d24, both real code faults:

1. flows.ts `sanitizeOfferedTimes` recomputed the day a second time: `if (!parsed) day =
   parseTargetDate(text)?.date ?? today`. That line undid the freeze above it, so the times were
   computed for today while the list still said the day the patient was choosing from. The patient
   was shown tonight's slots labelled Wednesday, and the reply said «النهاردة». It now keeps the
   frozen day there too.
2. The bare-yes path took the FIRST time of a printed list as the time the patient meant
   (`offeredSlots.times[0]`), so «أيوه احجزه برضه» produced «أحجزلك ... الساعة 5:00؟ رد بـ "أيوه"» for a
   time nobody named. It now only answers a single offered time (or a held slot). This is the same
   rule as the original decision: a bare yes to a list asks which one.

The `[choice] offer-day-kept` line now carries the `times` and `freeOnKept`, so a frozen label over
times computed for another day can never look right in the log again.

New Arabic tests (round68, now seven): the times offered are free on the day the list names; a bare
yes to a list never turns the first time into a confirmation. Both pass here. They also pass on
98024d24 with stub replies, because the engine's own offer block sets the list before the model's
times are read, so the verifier's live shape is still not reproduced deterministically.

## Round 7 (2026-12-15, «الأربع» and the false claim)

1. The weekday parser did not know the colloquial «الأربع» (with hamza on the alef): AR_WEEKDAYS had
   «الأربعاء|الاربع». A patient who said «عايز كشف أسنان الأربع الساعة 5:30 مساءً» had no day read at
   all, so the list fell back to today and the reply said «النهاردة». Now «الأربعاء|الاربعاء|الأربع|
   الاربع|يوم الأربع» all resolve to Wednesday. That also explains why it was 1 in 6: when the day is
   unreadable the offer depends on which branch answers and on the two recent user messages, so the
   same sentence can land on today one run and not the next.

2. The engine told the patient they had asked for a time they never named. Five reply sites said
   «إنت طلبت {time}. أأكدهولك؟» for whatever slot was held, including a slot the model proposed. They
   now go through heldTimeAsk(), which only says the patient asked for it when the record holds that
   exact time with source "named"; otherwise it says «أقرب ميعاد متاح عندي {time}». And the model's own
   text is checked: stripUnclaimedChoice() drops any reply that claims the patient named or chose a
   time the record cannot back, replacing it with the engine's which-time question.

Both new Arabic tests are red on 3b18d350 and green here:
- round68 «الأربع» is Wednesday: offeredSlots.day was undefined (the day was never read);
- round68 the bot never claims a patient choice the record does not hold: the raw «إنت طلبت 5:00
  مساءً. أأكدهولك؟» reached the patient.

## Round 8 (2026-12-15, the Arabic loop and the week forms)

1. The name is collected after a time exists. A model reply that asks for the name while nothing is
   settled (no record, no hold) is replaced with the which-time question.
2. A patient who only affirms converges. The which-time question is asked with the times; a second
   affirmation gets a numbered list («اكتبلي رقم الوقت: 1) 6:00 2) 6:30 3) 7:00»), a third gets a
   different lead-in, and a fourth hands the chat to staff instead of asking again. A bare number is
   the patient naming that time: it is recorded (source "named", from "the number in the list the
   patient was shown") and books, asking for the name first when the clinic needs one.
3. «الأسبوع الجاي» / «الأسبوع اللي جاي» / «الأسبوع القادم» / "next week" are read as the same
   weekday next week.
4. A model reply that names its own day is left alone: the engine no longer rewrites the day of a
   sentence the bot already stated.

Tests: round68 grew to ten Arabic tests including the loop; round46 now asserts the week phrases
resolve (its old list asserted they were unresolvable) and keeps «آخر الأسبوع»/«بعد شهر»/end of the
week as the unresolved cases; round48's two day-question tests use «آخر الأسبوع» for the same reason.
Engine suite: 779 tests, all green.

## Round 9 (2026-12-15, the moving menu)

The offer list kept its day but its contents changed between turns: the same conversation was shown
6:00/6:30/7:00 and then 9:00/9:30/10:00 on the same day, with no patient message asking for another
part of the day. The writer was sanitizeOfferedTimes: it rebuilt the list from the day's first free
times. It now keeps the times already offered while they are still free, unless the patient asked
for another part of the day (requestedPeriod). New trace line: [choice] offer-list with day, times
and previous, so the next run can show the list is the same across the turns of one choice.

A stray number after a completed booking was answered with the model's «مش فاهم قصدك برقم 2». With a
booking in hand and no list on the table, a bare number now answers with the booking and its options.

Tests: round68 is twelve Arabic tests; the two new ones (the list is identical across the turns of one
choice, and a number after a booking is a follow-up) fail on 3b18d350. Engine suite 781, all green.

## Round 10 (2026-12-15, the writer behind «النهاردة», and service questions)

The name-turn drift was not in sanitizeOfferedTimes alone: the day was recomputed a second time inside
it (`if (!parsed) day = ... ?? today`), which undid the frozen day, so the times were built for today
and the reply said «النهاردة» while the stored list kept the frozen day. That fallback now keeps the
frozen day. My fixture passes on 4f78ee86 as well, so the drift has no red test of its own; the trace
line [choice] offer-list shows day, times and previous for the next live run.

A bare number that matches no time on the list no longer falls through to small talk: the numbered
list is shown again. A number that matches books, as before.

Service questions are answered from the clinic's own service and price list (src/serviceAnswers.ts):
a listed treatment gets a yes with its price and a booking offer, no staff row; a treatment the clinic
does not list is said to be not on file and queued for the team. Only the "do you treat/offer X?"
shape is intercepted, so insurance, deletion requests and medical questions keep their own flow.
round55's two service-question tests were updated with reasons (the clinic there lists only «كشف», so
sensitive teeth is an unlisted treatment now).

Engine suite: 785 tests, all green.

## Round 11 (2026-12-15, the list collapsing on the name turn)

The verifier's line named it: [choice] offer-list {"times":["18:00"],"previous":["18:00","18:30","19:00"]}.
The writer was the branch in sanitizeOfferedTimes that remembers the model's own offer when its times
are real: on the name turn the model printed one of the three times, and that branch recorded the one
time, replacing the list. Now, when the patient's message names no time and no day and the reply
prints at most one time that is already on the list, the list is kept whole and the patient is shown
it again. A patient who names a day (being offered one time to confirm) is unaffected.

Red test: round68 "a name turn that prints one time does not narrow the list" fails on 188545bb
(["17:00","18:00","18:30"] becomes ["18:00"]) and passes here.

round55's urgent-row test is back to asserting zero rows for a service question about a treatment the
clinic lists (the clinic there lists only «كشف», so the question is about a checkup); the unlisted
treatment keeps its own test that asserts a queued row.

## Round 12 (2026-12-15, the list is the patient's menu)

The rule is now blunt: when the patient's message names no time and no day, a model reply never
rewrites the stored offer list, however many of its times the reply prints. The list changes only when
the patient names a time or a day, or a listed time is genuinely gone from the clinic's schedule (in
which case the remaining list is shown again in full). The previous form counted the times the reply
printed, so a reply printing two of three still narrowed the list to those two — the verifier caught
that on 8baea93d as ["18:00","18:30"] against ["18:00","18:30","19:00"].

round68 gained "a name turn never narrows the list, however many times the reply prints": one, two and
three printed times, each asserting the stored list is unchanged. The two-time case is red on
8baea93d; all three pass here.
