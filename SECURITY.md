# Security notes

What the code does today, and what the operator must do.

## What is logged

The engine and the gateway log identifiers and shapes, not patient content.

- Phone numbers appear masked to the last four digits (`***1234`) where an operator needs to follow
  one conversation.
- Message bodies, bot replies, knowledge-base answers, transcripts and model output never reach a
  log line. Where the size matters for debugging, the length is logged instead (`replyLength`,
  `bodyLength`, `textLength`, `contentLength`).
- The turn log records `clinic_id`, conversation state, action, confidence, slot and reply length.
- Exceptions are logged with their message and stack, which name code paths and SQL, not row values.
- The gateway logs which fields are present and the last four characters of a chat id, never a body.
- `LOG_LEVEL=warn` (or `error`) removes the remaining info lines entirely if an operator wants that.

## Sessions

The session is an httpOnly, SameSite=Lax cookie, Secure when the request arrived over HTTPS. Logout
revokes the token server-side for the rest of its lifetime, so a copied cookie stops working at
logout rather than at expiry. Disabling or demoting an account takes effect on the next request
because the middleware re-reads the account row.

Two limits of the revocation list, stated rather than implied:

1. **It is in memory.** A restart empties it, so a token that was revoked by logout becomes valid
   again for the remainder of its hour. The window is bounded by the token lifetime (one hour), and
   restarting the engine is an operator action, not something a patient can cause.
2. **It is per process.** A second engine replica would not share it: a logout on replica A would
   leave the same token alive on replica B. One engine process is the supported shape, and the
   deployment in `docker-compose.yml` runs one. Running two replicas behind a load balancer needs a
   shared revocation store first; it is not supported today.

Tokens carry a random `jti` so two sessions minted in the same second are distinct, which makes
"revoke this session" exact rather than "revoke this second".

## Open security item: the CSP still allows inline script

The portal sends a Content-Security-Policy on every response, but it has to include
`script-src 'unsafe-inline'` because each portal page is one inline `<script>` block with inline
`on*` handlers. That means the policy does not stop an injected inline script. It is defence in
depth with a hole in it, not a fix.

The pages no longer load a third-party script: Tailwind is the pinned 3.4.16 build served from
this origin at `/tailwind.min.js`, so `script-src` needs only `'self'`. Google Fonts remains a
stylesheet and font source only.

This is not a small hole. An injected script would run same-origin with the staff session attached:
it could read patient records, the CSV export and the inbox through the victim's own session, and
from an owner session it could create a reception account that outlives the victim's session. The
earlier claim in this file that there was "nothing worth stealing" was wrong.

What actually stops stored XSS today is escaping: every stored value (appointment name, doctor
name, clinic name/address/phone, handover reason, conversation name, team email, knowledge base
question and answer) is escaped server-side or rendered with `textContent`, and the chat list is
built as DOM nodes rather than HTML. The session cookie is httpOnly and no token is stored where
page scripts can read it, so an injected script would find nothing to steal even if one ran.

Roadmap, behind the model swap and the Cloud API move: move the portal off inline handlers and
inline script blocks (event listeners registered from one bundled file), then drop
`'unsafe-inline'` from `script-src` and `style-src` and use a per-response nonce.

## Authentication
- **Service-to-service:** engine, gateway and scheduler call each other with the `x-internal-token` header (`INTERNAL_API_TOKEN`), compared in constant time. If the variable is unset, internal routes accept loopback callers only and answer 503 to anyone else. Set it in production.
- **Portal:** HMAC-SHA256 session tokens signed with `PORTAL_SESSION_SECRET` (32+ characters, required when `NODE_ENV=production`). Routes are tenant-scoped.
- **Meta webhook:** `POST /webhook` verifies `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `META_APP_SECRET`), constant-time. Missing or wrong signature gives 401. If `META_APP_SECRET` is unset the endpoint answers 503 (fail closed). `GET /webhook` checks `META_WEBHOOK_VERIFY_TOKEN`.

## Data
- Every tenant-owned row carries `clinic_id`; reads go through tenant guards. `npm run test:cross-tenant` covers isolation.
- Media links are signed with `MEDIA_SIGNING_KEY`.
- SQLite file lives on a volume; back it up and restrict file access. Patient phone numbers and chat text are stored in clear text in that file. Encrypt the disk.
- Retention: the scheduler prunes old records on a 90-day cycle.

## LLM safeguards
- The model only proposes. The engine re-validates every slot (working hours, free, not in the past) before writing.
- A reply may not claim a booking or a cancellation unless the engine performed it. Doctors are never chosen for the patient silently.
- Emergency phrases escalate to staff.
- Patient text is sent to the configured LLM provider. Tell clinics and check the provider's data terms.

## Operator checklist
1. Set `INTERNAL_API_TOKEN`, `PORTAL_SESSION_SECRET`, `MEDIA_SIGNING_KEY`, `META_APP_SECRET` (Cloud API).
2. Keep the gateway `/qr` and `/internal/*` routes off the public internet; only `/webhook` must be public.
3. Terminate TLS in front of the services.
4. Never commit `.env`. Rotate keys if one leaks.

## Sessions
- The portal token travels in the `Authorization` header or the `portal_token` cookie. A token in
  the query string is ignored, because URLs end up in browser history and proxy logs.
- Every request re-checks the account row: a disabled account, a deleted one, or one moved to
  another clinic loses its session on the next call instead of when the token expires.
- Ten wrong passwords for one address within fifteen minutes answers 429 with `Retry-After`. The
  counter lives in the engine process, which matches the supported shape (one engine process); a
  restart clears it.

## Dependencies

- Direct dependency `zod` is 4.6.7 in all four services (the advisory for memory exhaustion while
  validating oversized collections is fixed by that upgrade).
- `npm audit` reports 0 critical, 12 high, 9 moderate (21 total). The rest sit inside the WhatsApp
  Web transport and are accepted risk **for that transport only**: `puppeteer` and its helpers
  (9), and `whatsapp-web.js` plus `unzipper` (2). They are reachable only through code that talks to
  Chrome or parses media from a WhatsApp contact; the gateway's HTTP surface and its debugging port
  must stay off any published port, which `docker-compose.yml` does.
- `unzipper` is a Zip Slip (CVSS 8.1) reachable through an archive sent to the clinic's number. It
  is retired with the transport, and it must be closed before any clinic is allowed to send
  documents to the bot. Until then, treat "patients may send files" as unsupported.
- The plan of record is to leave this transport behind for the Cloud API, after which this part of
  the list collapses. Do not force-upgrade it in place.

## Known gaps
- `npm audit` runs by hand each review round, not in CI.
- `whatsapp-web.js` is unofficial; a number can be banned. The Cloud API transport avoids that.
- No rate limiting on the public webhook beyond what the reverse proxy adds.
