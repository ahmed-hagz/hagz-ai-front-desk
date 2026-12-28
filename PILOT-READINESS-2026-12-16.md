# Pilot readiness — Hagz engine, 16 December 2026

Written at the end of the 15–16 December work. It says what is verified, what is known red and why,
and what I would refuse to ship with. Everything below was checked against an extracted archive with
`scripts/suite.sh` (which prints `pwd` and a tree digest), not against a working tree.

## Verified green, in the engine and in a live run

- **Booking integrity, the class that started this.** A time the patient names in their own message is
  the only thing that can be held or written; a bare yes to a list asks which time and never books the
  first; the offer list is the patient's and only they, or a genuine availability change, may alter it;
  a held request survives a re-ask; a refused time is not held and not booked. Live: 15 conversations,
  66 turns, 11 bookings with correct dates, zero handoff lines, on the 15 Dec night run.
- **Shown equals stored.** The invariant is asserted (set equality, not subset) across the shapes that
  print times, and the store is narrowed at the last gate to whatever the reply printed, whatever
  action produced it.
- **Provider failures.** A 429/timeout/truncated completion no longer hands the patient to staff or
  loses the booking: the state survives the failed turn and the next message continues it (c5, proven
  red-then-green and live). `finish_reason: "length"` is retried once with a larger budget, timeouts
  retry with backoff, and every completion logs provider, tokens and finish reason.
- **The fallback line** says the message is saved, that the clinic replies here, and offers to carry
  the booking on — no technical wording, no "send it again".
- **The model's own prose** cannot state the wrong day (اليوم/النهاردة/بكرة are corrected against the
  recorded slot), and cannot claim a booking when no row exists (last gate, checks the row not the
  action).
- **Ambiguous hour.** «at 5» / «الساعة 5»: if the clinic can serve both readings the patient is asked
  which half of the day; if only one is bookable, that one is taken. Nothing is held or booked from an
  ambiguous hour.
- **Clock plumbing.** `setEngineNow()` lets a fixture choose the engine's notion of now; both
  `todayInZone` and `nowNaiveInZone` honour it. One fixture (round54) is pinned and green.

## Known red, with the reason

1. **A named time outside the current offer list can vanish.** The family behind c2, en2, c11 and c10:
   the patient names a time the list does not hold, and the reply can show an unrelated list, or the
   engine can act on a time the reply never mentions. Three placements were tried and reverted (an
   early engine branch; the same branch gated on `lastWasGlitch`; a post-model text gate) because each
   turned core booking tests red (`book.e2e`, `escalate-after-glitch`, `round13/17/19/20/22/23`).
   Diagnosis: the named time has to be part of the turn's state before the turn decides what it is —
   a refactor of how the offer set is built, not another guard. **Post-pilot.**
2. **Three fixtures are clock-entangled** (`round54` is fixed; `round65`, `round68` are not). They
   compute tomorrow()/next-weekday at start and encode weekday words in their own messages, so they can
   pass at 23:58 and fail at 00:01. Pinning needs each fixture's date chosen first and its weekday
   words rewritten to match. Until then a suite result near midnight is not trustworthy.
3. **English prompt weight.** An English booking turn carries ~4,750 prompt tokens against Arabic's
   ~3,400. The weight is the persona block: the English prompt sends almost the whole `en.md` (7,895
   of 7,903 chars) while the Arabic path composes 5,290 of 9,217. The fix is composing English the way
   Arabic is composed, or trimming `en.md` — not yet done, and not measured at the provider.

## What I would refuse to ship with

- Any build where the suite is green on a working tree and unverified on the archive actually sent.
  Every number in this note came from an extraction, and `scripts/suite.sh` refuses to run against the
  working tree on purpose.
- A build that fixes live reds by turning core booking tests red. That trade was offered twice and
  declined twice; it is the reason items 1 and 2 are still open instead of half-done.
- The named-time family shipped as a fourth guard. If a patient names a specific time and the engine
  cannot serve it, the current behaviour can stay silent about it; that is a known, described defect,
  not an unknown one.
- Any claim about a provider failure rate that came from the stub harness. Every failure figure in
  `scripts/provider-load.ts` is injected locally; only a live run measures a real rate.
