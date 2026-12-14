# Reminder templates and Meta's rules

Checked 2026-12-09 against Meta's own documentation. This file is the reference for what a reminder
may say, what it may not, and what the code does today.

## The rule that decides everything: the 24-hour window

When a patient messages the clinic's number, a 24-hour customer service window opens, and every
message they send resets it. Inside the window the clinic may send free-form messages ("service
messages"), which need no approval. When the window is closed, **only pre-approved template
messages** may be sent.

Sources:
- Meta, Service messages: <https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages>
  ("Service messages are free-form messages that you can send to WhatsApp users during a customer
  service window... To message WhatsApp users outside of a customer service window, use template
  messages instead.")
- Meta, template fundamentals, as summarised with quotation in
  <https://botsense.io/blog/whatsapp-appointment-reminders-rules/> (2026-10-07): "Template messages
  are the only type of message that can be sent to WhatsApp users outside of a customer service
  window", and Meta's pricing page: businesses can only send non-template messages while the window
  is open.

A reminder for an appointment booked days earlier, sent the day before, is almost always outside the
window. So a reminder is a template, not a free-form message, unless the patient happened to write
that day.

## What a utility template may and may not contain

Utility templates cover a specific, existing transaction: an appointment reminder, an update, a
receipt. For an appointment reminder that means:

- It must name the thing that exists: the clinic, the date, the time. A reminder with no specific
  appointment in it reads as marketing and gets re-categorised or rejected.
- No promotional content: no offers, no discounts, no "book again and save", no seasonal greetings,
  no upsell of another service. Promotional language moves the template to the marketing category,
  which costs more per message and can be rejected outright.
- No content that asks the patient to start a new conversation for a commercial purpose. Asking
  them to confirm attendance is fine; asking them to book another service is not.
- Variables are positional (`{{1}}`, `{{2}}`...). A variable must not be the entire body, and every
  variable needs a sample value at submission.
- The opt-in must exist before the first reminder. A patient who books through the bot has messaged
  the clinic, which is the opt-in; the booking record is the evidence.

## The template to submit (ready to paste into WhatsApp Manager)

- Name: `appointment_reminder`
- Category: **Utility**
- Language: `ar` (Egypt). A second language `en` if English-speaking patients are expected.
- Header: none (a text header costs nothing extra but adds nothing here).
- Body:

  ```
  تذكير بموعدك في {{1}}
  التاريخ: {{2}}
  الساعة: {{3}}
  العنوان: {{4}}
  لو محتاج تعدّل أو تلغي الموعد، رد على الرسالة دي.
  ```

- Samples: `{{1}}` = عيادة النور للأسنان، `{{2}}` = الخميس ١٠ ديسمبر ٢٠٢٦، `{{3}}` = ٩:٠٠ صباحاً،
  `{{4}}` = ١٢ شارع الجيش، وسط البلد، القاهرة.
- Buttons: two quick replies, `تأكيد الحضور` and `محتاج أعدّل`.

What is deliberately **not** in it: the clinic's phone number (the patient is already messaging the
clinic, and a number in a reminder invites a phone call the clinic may not staff), any emoji-heavy
formatting, any offer, and any instruction to book again.

## What the code does today

`services/scheduler/src/reminders.ts` renders the deterministic Arabic reminder and asks
`chooseReminderDelivery` how it may be sent: a patient message within the last 24 hours keeps the
window open, so the reminder goes as free-form text; otherwise it goes as the approved template,
with the clinic name, date, time and address as its four body parameters. The mode is stored on the
reminder row (`delivery_mode` = `text` | `template`), and a reminder the provider refuses is marked
`refused` instead of disappearing.

The gateway's `/internal/send` accepts a `template` payload and, on the Cloud transport, posts it as
`type: template`; the WhatsApp Web transport has no template concept, so it falls back to the text
that travels in the same payload.

The portal shows the outcome on the inbox: «التذكيرات: 3 بقالب معتمد · 1 رسالة عادية · 1 مستنية ·
1 مرفوضة», in red when anything was refused.

Tests: `services/scheduler/test/reminder-window.test.ts` (window boundaries, template payload, the
stored mode, the refused label) and `services/gateway/test/cloud-template.test.ts` (payload shape,
provider rejection surfaced).

## What is still open

1. **The template is not submitted yet.** `appointment_reminder` has to be created in WhatsApp
   Manager and approved before any of this can deliver a real reminder. The name is configurable
   with `REMINDER_TEMPLATE_NAME`.
2. **Nothing here has been sent to a real WhatsApp number.** The Cloud path is tested against a
   stubbed fetch, not against Meta.
3. **A refused template currently stops that reminder** (status `superseded`, mode `refused`) and
   the owner sees the count. A retry policy once the template is approved, and surfacing the
   provider's own error code next to the count, are the next steps.
4. The 24-hour window is judged from `message_log` for the same clinic and the last 9 digits of the
   number, which matches how the engine logs inbound messages.
