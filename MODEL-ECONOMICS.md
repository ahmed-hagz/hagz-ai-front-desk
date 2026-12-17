# Model economics, measured

Numbers in this file come from the real provider on 2026-12-09, not from a price page multiplied
by a guess. Re-measure with `scripts/live-burst.ts` (throughput) and the engine's turn log (tokens)
before quoting a price to a clinic.

## What a turn costs

Per-turn tokens below are the provider's own `usage` numbers from real turns on this key today
(system prompt 4,750 characters + clinic facts + last 4 messages): about **4,000 input** and
**300 output** tokens, reasoning tokens included in the completion count. Prices are from Groq's
model table, read live on 2026-12-09.

| Model | Price per 1M (in / out) | Per turn | Per clinic day (240 turns) | Per clinic month (7,200 turns) |
| --- | --- | --- | --- | --- |
| `openai/gpt-oss-120b` | $0.33 / $0.71 | $0.00153 | $0.37 | **$11.04** |
| `openai/gpt-oss-20b` | $0.17 / $0.36 | $0.00079 | $0.19 | **$5.67** |

240 turns a day is 40 patients x 6 turns. Ten clinics on the 120b model is about $110 a month;
ten on the 20b model about $57.

These are the **no-cache** numbers. Groq's prompt caching is a real discount on this account type
(see below), so the actual bill should be lower; the size of the discount depends on how much of
the 4,000-token input is the repeated prefix.

## Prompt caching (checked 2026-12-09)

Groq's prompt-caching docs say caching is automatic on every request, free to enable, and applies
a **50% discount to cached input tokens**. Supported models include both
`openai/gpt-oss-120b` and `openai/gpt-oss-20b`. Cache entries expire after 2 hours without use,
and cached tokens do not count towards rate limits.

Because the system prompt is identical on every turn of every patient at a clinic, most of the
input side is a cache hit once a clinic is busy. Bounds on the monthly figure:

| Case | 120b | 20b |
| --- | --- | --- |
| No caching (upper bound) | $11.04 | $5.67 |
| Input fully cached (lower bound) | $6.29 | $3.22 |

The true number sits between them, and which end it lands near is decided by one measurement: the
`cached_tokens` field on a second turn with the same prefix. That measurement needs the API key
back in the sandbox (the working copy was deleted after the last live run, as agreed).

## What the free tier carries

Measured from the account's own response headers and from a burst against the real model:

- 1,000 requests a day and 8,000 tokens a minute. A turn asks for about 4,000 tokens, so the
  ceiling is about two turns a minute, and 1,000 turns a day across the whole account.
- Three patients typing at once, one clinic: 7 turns in a minute, 3 answered, 4 ended in the
  apology message, 16 of 19 provider requests were 429s, p50 latency 24s, p95 29s.
- One patient at a time fits. Two sometimes, with visible delay. Three does not.

The paid tier on the same key allows 250,000 tokens a minute and 1,000 requests a minute, so three
concurrent patients is about 5% of the ceiling and the burst stops being an event.

## Levers, in order of value

1. Prompt caching. It halves the price of the part of the input that repeats, which is the system
   prompt and clinic facts. On the 120b model that is up to $4.75 a clinic per month, and it needs
   no code change.
2. Shorter system prompt. Measured, not theoretical: the diet from 12,097 bytes to 4,665 characters
   cut the per-turn request from 5,400 tokens to about 4,000.
3. `reasoning_effort: low` for gpt-oss. Measured: the same one-line Arabic request spent 51
   reasoning tokens at the default effort and 30 at low, with a better answer.
4. History window of 4 messages instead of 8.
5. `max_tokens` 600 with a floor of 400. The floor exists because reasoning can eat a small budget
   and return an empty reply.
6. The 20b model for turns that do not need the large one. It is roughly half the price per turn; Not implemented: it needs a routing
   rule and a way to prove the smaller model holds booking discipline.
