# Integration guide

## LLM provider
Set `LLM_PROVIDER` and `LLM_API_KEY`.

| Provider | Default model | Fallback | Notes |
| :-- | :-- | :-- | :-- |
| `groq` | `openai/gpt-oss-120b` | `openai/gpt-oss-20b` | Free tier ~8,000 tokens/min |
| `gemini` | `gemini-3.5-flash-lite` | `gemini-3-flash-preview` | Free tier ~15 requests/min. Google retires models for new keys, so override `LLM_MODEL` if you get 404 |
| `custom` | as groq | as groq | Any OpenAI-compatible server: set `LLM_BASE_URL` and `LLM_MODEL` |

The client retries on 429/5xx, re-asks once if the JSON is malformed, then tries the fallback model. If everything fails the patient gets a polite message and staff can take over.

## WhatsApp
**whatsapp-web.js (default):** open `/qr` on the gateway and scan. One session per gateway container.

**Meta Cloud API:**
1. Create an app with the WhatsApp product and a phone number. Create a system-user token.
2. Webhook URL `https://<host>/webhook`, verify token = `META_WEBHOOK_VERIFY_TOKEN`, subscribe to `messages`.
3. `.env`: `WHATSAPP_TRANSPORT=cloud`, `META_APP_SECRET`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`.
4. Link the clinic to its `phone_number_id` (operator action, shared token):

   ```bash
   curl -X POST http://localhost:3020/api/clinics/<clinic id>/whatsapp-account \
     -H "x-internal-token: $INTERNAL_API_TOKEN" -H "Content-Type: application/json" \
     -d '{"phone_number_id":"105938472918234","to_number":"+20227355555","waba_account_id":"92837461928374"}'
   ```

   `GET /api/clinics/<clinic id>/whatsapp-account` lists what is linked. One number can belong to
   one clinic; a second link answers 409. Inbound webhooks for an unlinked number get 404. The
   portal's Meta card is disabled in this release and saves nothing.
5. Reminders sent outside the 24-hour window need an approved message template. The current reminder sender sends plain text, so templates are not wired yet.

## Clinic data the bot reads
Name (`name`, `name_en`), address (`address`, `address_en`), phone, working hours, slot length, timezone, doctors (name, specialty), services, price list. English replies use the `_en` fields when set.

## Internal HTTP API
- `POST engine /internal/event` `{type:"message.created", payload:{phone,msgText,isMedia,kind,ts}}` returns `{reply}`.
- `POST gateway /internal/send` `{phone,text}` sends one message. Used by the scheduler for reminders.
- Both need `x-internal-token`.
