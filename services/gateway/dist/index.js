import { internalToken, requireInternalToken } from "./internalAuth.js";
import { assertRunSettings, describeRunSettingsWarning, RunSettingsError } from "@ai-front-desk/contracts";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
// Default beside the repo's data dir, not the container's /app path: on a manual install
// /app does not exist, so every mapping write failed silently and reminders fell back to the
// raw chat id. Compose sets PHONE_MAP_FILE explicitly to its volume path.
/** Resolved per call, not once at import: a test or a second clinic can point PHONE_MAP_FILE at its
 * own file in the same process (2026-12-14). */
function mapFile() {
    return (process.env.PHONE_MAP_FILE ||
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..", "data", "phone_to_chat.json"));
}
export const phoneToChatId = new Map();
/**
 * Extra refusal at the live gate: a LID whose recorded alias is a fixture number is blocked too.
 * Only a stale map can be wrong here, and a stale map can only deny a send, never allow one.
 */
export function isBlockedLiveRecipient(value) {
    if (isFixtureRecipient(value))
        return true;
    const address = String(value).trim();
    if (!/@lid$/i.test(address))
        return false;
    for (const [phone, chat] of phoneToChatId.entries()) {
        if (chat === address && isFixtureRecipient(phone))
            return true;
    }
    return false;
}
export function loadPhoneToChatMap() {
    if (automatedTestProcess && !process.env.PHONE_MAP_FILE)
        return;
    try {
        if (existsSync(mapFile())) {
            const raw = readFileSync(mapFile(), "utf-8");
            const obj = JSON.parse(raw);
            for (const [k, v] of Object.entries(obj)) {
                if (typeof v === "string" && v)
                    phoneToChatId.set(k, v);
            }
            console.log(`[gateway] Loaded ${phoneToChatId.size} phone-to-chat mappings from ${mapFile()}`);
        }
    }
    catch (err) {
        console.warn(`[gateway] Could not load ${mapFile()}:`, err);
    }
}
export function savePhoneChatMapping(phone, chatId) {
    if (!phone || !chatId)
        return;
    const clean = phone.replace(/@(c\.us|s\.whatsapp\.net|lid)$/, "").trim();
    const digits = phone.replace(/\D/g, "");
    phoneToChatId.set(phone, chatId);
    if (clean)
        phoneToChatId.set(clean, chatId);
    if (digits)
        phoneToChatId.set(digits, chatId);
    if (automatedTestProcess && !process.env.PHONE_MAP_FILE)
        return;
    try {
        const obj = {};
        for (const [k, v] of phoneToChatId.entries()) {
            obj[k] = v;
        }
        writeFileSync(mapFile(), JSON.stringify(obj, null, 2), "utf-8");
    }
    catch (err) {
        // Not fatal — the in-memory map still works for this process — but a silent failure here
        // means the mapping is lost on restart, so say where it failed instead of swallowing it.
        console.warn(`[gateway] could not save the phone->chat map to ${mapFile()}:`, err instanceof Error ? err.message : err);
    }
}
// Initial load
loadPhoneToChatMap();
// Pre-seeded mappings live in PHONE_CHAT_SEED ("phone=chatId,phone=chatId"), never in source:
// a hardcoded number in this file would ship the previous owner's contacts to every buyer.
for (const pair of ((!automatedTestProcess || process.env.PHONE_MAP_FILE ? process.env.PHONE_CHAT_SEED : "") ?? "").split(",")) {
    const [phone, chatId] = pair.split("=").map((v) => v?.trim());
    if (phone && chatId && !phoneToChatId.has(phone))
        savePhoneChatMapping(phone, chatId);
}
/**
 * AI Front Desk — Gateway main (T025/T026, US1, contracts/wa-events.md).
 *
 * The gateway is the ONLY service that touches the WhatsApp client. It:
 *   • owns the whatsapp-web.js session (LocalAuth + headless Chromium, whatsapp.ts);
 *   • exposes /health and /qr on loopback only (re-pair ready, /qr disappears on ready);
 *   • normalizes each raw message → engine via toEngine.forwardToEngine →
 *     sends the engine's Arabic `{reply}` back to the same chat.
 *
 * The engine owns ALL message understanding; the gateway never inspects content. On any
 * engine/LLM failure the gateway still replies with a graceful Arabic fallback so the
 * customer is never left hanging (constitution V).
 *
 * `processMessage` and `createGatewayApp` are exported pure so tests can drive the whole
 * wiring with a mock engine + mock sender; `main()` only boots when run as the entry.
 */
import path from "node:path";
// readFileSync imported above
import { fileURLToPath } from "node:url";
import express from "express";
import { config } from "dotenv";
import { normalizeMessageAsync, forwardToEngine } from "./toEngine.js";
import { createGatewayClient, clearStaleLocks } from "./whatsapp.js";
import { InboundFilter, PairingDetector, isPatientTyping } from "./receiveFilter.js";
import { createOutboundGate, insideOutboundWindow, SEND_PATHS } from "./outboundWindow.js";
import { logOutbound, maskRecipient } from "./logRecipient.js";
import { assertLiveTransportRuntime, automatedTestProcess, isFixtureRecipient } from "./liveTransportPolicy.js";
import { resolveSessionDir } from "./sessionPolicy.js";
import { healthHandler } from "./health.js";
import { z } from "zod";
import { resolveClinicByPhoneNumberId, resolveCloudCredentials } from "./resolveClinic.js";
import { sendClinicCloudText, verifyMetaSignature } from "./cloudApi.js";
/** Meta Cloud API webhook verification query parameters (GET /webhook). */
const metaVerifySchema = z.object({
    "hub.mode": z.enum(["subscribe", "unsubscribe"]),
    "hub.challenge": z.string(),
    "hub.verify_token": z.string(),
});
/** Meta Cloud API incoming message webhook body (POST /webhook). */
const metaWebhookSchema = z.object({
    object: z.literal("whatsapp_business_account"),
    entry: z.array(z.object({
        id: z.string(),
        changes: z.array(z.object({
            value: z.object({
                messaging_product: z.literal("whatsapp"),
                metadata: z.object({
                    display_phone_number: z.string(),
                    phone_number_id: z.string(),
                }),
                contacts: z.array(z.object({ profile: z.object({ name: z.string() }), wa_id: z.string() })).optional(),
                messages: z.array(z.object({
                    from: z.string(),
                    id: z.string(),
                    timestamp: z.string(),
                    type: z.enum(["text", "image", "voice", "audio", "video", "document", "sticker", "location", "contacts", "button", "interactive"]),
                    text: z.object({ body: z.string() }).optional(),
                    image: z.object({ id: z.string(), mime_type: z.string(), sha256: z.string() }).optional(),
                    voice: z.object({ id: z.string(), mime_type: z.string(), sha256: z.string() }).optional(),
                })).optional(),
                statuses: z.array(z.object({ id: z.string(), status: z.string(), timestamp: z.string(), recipient_id: z.string() })).optional(),
            }),
            field: z.literal("messages"),
        })),
    })),
});
/** Classify Meta message type to our internal kind. */
function classifyMetaKind(type) {
    if (type === "image" || type === "sticker")
        return "image";
    if (type === "voice" || type === "audio" || type === "ptt")
        return "voice";
    return "text";
}
/** Convert a Meta webhook message to our internal MessageCreated DTO. */
function normalizeMetaMessage(msg, phoneNumberId, resolvedClinicId) {
    const kind = classifyMetaKind(msg.type);
    const isMedia = kind !== "text";
    return {
        clinic_id: resolvedClinicId,
        phone: msg.from,
        msgText: isMedia ? undefined : msg.text?.body,
        isMedia,
        kind,
        ts: new Date(parseInt(msg.timestamp) * 1000).toISOString(),
    };
}
/**
 * Handle a Meta Cloud API webhook message (POST /webhook).
 * Validates the webhook, resolves the clinic via phone_number_id, forwards to engine.
 */
async function handleMetaWebhook(req, res, outbound) {
    // Authenticate the sender first: only Meta knows the app secret. Fail closed when it is unset.
    const appSecret = process.env.META_APP_SECRET;
    if (!appSecret) {
        console.error("[gateway] META_APP_SECRET not set — refusing webhook deliveries");
        res.status(503).json({ error: "webhook not configured" });
        return;
    }
    const signature = req.header("x-hub-signature-256");
    if (!verifyMetaSignature(req.rawBody, signature, appSecret)) {
        console.warn("[gateway] Meta webhook: bad or missing X-Hub-Signature-256");
        res.status(401).json({ error: "invalid signature" });
        return;
    }
    const parseResult = metaWebhookSchema.safeParse(req.body);
    if (!parseResult.success) {
        res.status(400).json({ error: "invalid webhook payload" });
        return;
    }
    const payload = parseResult.data;
    const engineUrl = process.env.ENGINE_URL;
    if (!engineUrl) {
        console.error("[gateway] META WEBHOOK: ENGINE_URL is not set — cannot resolve clinic");
        res.status(500).json({ error: "engine not configured" });
        return;
    }
    // Process each entry (typically one per webhook delivery)
    for (const entry of payload.entry) {
        for (const change of entry.changes) {
            const value = change.value;
            const phoneNumberId = value.metadata.phone_number_id;
            // Resolve clinic from phone_number_id via engine HTTP call (sole inbound resolver, FR-003).
            // The gateway MUST NOT import engine DB modules — they don't exist in the Docker image.
            const clinic = await resolveClinicByPhoneNumberId(phoneNumberId, engineUrl);
            if (!clinic) {
                console.warn(`[gateway] Meta webhook: no clinic mapped for phone_number_id=${phoneNumberId}`);
                res.status(404).json({ error: "clinic not found for phone_number_id" });
                return;
            }
            // Process messages (ignore statuses for now)
            if (value.messages) {
                for (const msg of value.messages) {
                    const sentAt = Number(msg.timestamp) * 1000;
                    if (!/^[1-9]\d{7,14}$/.test(msg.from) || !insideOutboundWindow(sentAt))
                        continue;
                    const route = { clinic: Number(clinic.id), scope: `cloud:${phoneNumberId}`, transport: "cloud" };
                    outbound.remember(route, msg.from, sentAt);
                    let text;
                    let sendPath = "bot_reply";
                    const slowAck = setTimeout(() => {
                        void outbound
                            .deliver({ clinic: route.clinic, route, recipient: msg.from, path: "bot_reply", text: SLOW_ACK })
                            .catch(() => { });
                    }, SLOW_ACK_MS);
                    try {
                        const dto = normalizeMetaMessage(msg, phoneNumberId, route.clinic);
                        text = (await forwardToEngine({ type: "message.created", payload: dto })).reply;
                    }
                    catch {
                        text = ENGINE_FALLBACK;
                        sendPath = "bot_fallback";
                    }
                    finally {
                        clearTimeout(slowAck);
                    }
                    if (text)
                        try {
                            const delivered = await outbound.deliver({ clinic: route.clinic, route, recipient: msg.from, path: sendPath, text });
                            if (!delivered.ok) {
                                // The patient never got this reply. Name the clinic and the reason so an operator can
                                // see it in the log and in the refused_send table (2026-12-13).
                                console.error(`[gateway] cloud reply refused for clinic ${route.clinic}: ${delivered.reason}`);
                            }
                        }
                        catch (err) {
                            console.error(`[gateway] cloud reply failed for clinic ${route.clinic}:`, err instanceof Error ? err.message : err);
                        }
                }
            }
        }
    }
    // Acknowledge receipt to Meta (200 OK within 20s)
    res.status(200).json({ status: "ok" });
}
/**
 * Handle Meta webhook verification (GET /webhook).
 * Meta sends hub.mode=subscribe, hub.challenge, hub.verify_token.
 * We must echo back hub.challenge if verify_token matches our configured token.
 */
function handleMetaVerify(req, res) {
    const verifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN;
    if (!verifyToken) {
        console.error("[gateway] META_WEBHOOK_VERIFY_TOKEN not set — verification will fail");
        res.status(500).json({ error: "webhook not configured" });
        return;
    }
    const query = metaVerifySchema.safeParse(req.query);
    if (!query.success) {
        res.status(400).json({ error: "invalid verification parameters" });
        return;
    }
    const { "hub.mode": mode, "hub.challenge": challenge, "hub.verify_token": token } = query.data;
    if (mode !== "subscribe") {
        res.status(400).json({ error: "unsupported mode" });
        return;
    }
    if (token !== verifyToken) {
        console.warn("[gateway] Meta webhook: invalid verify_token");
        res.status(403).json({ error: "invalid verify token" });
        return;
    }
    // Echo the challenge — Meta expects the raw challenge string as the response body
    res.set("Content-Type", "text/plain");
    res.send(challenge);
}
/**
 * The clinic this gateway serves. Throws rather than guess: the boot gate has already refused to
 * start without it, so reaching here with nothing set means the process was started some other way.
 */
export function gatewayClinicId() {
    const raw = (process.env.GATEWAY_CLINIC_ID ?? "").trim();
    const id = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isFinite(id)) {
        throw new Error("GATEWAY_CLINIC_ID is not set: this gateway does not know which clinic it serves. Set it in .env to the clinic id from the portal.");
    }
    return id;
}
/** Polite Arabic fallback when the engine is unreachable (constitution V). */
export const ENGINE_FALLBACK = "حدث خطأ مؤقت، حاول تاني بعد شوية";
/**
 * One short line while a slow model is still working (2026-12-13). Silence during a twelve-second
 * provider turn reads as a broken chat; a wait with a word in it does not.
 */
export const SLOW_ACK = "ثواني واحدة وهرد عليك.";
/** How long a turn may take before the patient hears the short line. */
export const SLOW_ACK_MS = Number(process.env.SLOW_ACK_MS ?? 5_000);
/**
 * One turn: normalize the raw WA message → forward the internal event to the engine →
 * hand the reply (or a polite fallback) to the caller to send. Never throws on an engine
 * failure — it always produces something safe to send. A send failure still propagates
 * so the caller (the event loop) can surface it.
 */
let gatewayMediaInFlight = 0;
export async function processMessage(rawMsg, sendMessage) {
    // One linked WhatsApp session serves one clinic; GATEWAY_CLINIC_ID says which, and the boot
    // gate refuses to start without it (2026-12-11). No default: stamping clinic 1 on a message from
    // a gateway that never chose a clinic is how a second clinic gets answered by the first.
    // Nothing in the gateway used to fetch the bytes: every real voice note reached the engine as
    // kind=voice with no audio and the patient heard "I can't hear it" (2026-12-11). Download once,
    // here, and log the outcome either way so a missing payload is never silent.
    const clinicId = gatewayClinicId();
    const wantsBytes = rawMsg.type === "ptt" || rawMsg.type === "audio" || rawMsg.type === "voice" || !!rawMsg.mediaBase64;
    // Gate before download: bounding only the engine would still let concurrent voice notes
    // multiply memory in the browser gateway. Reserve across download and forwarding.
    if (wantsBytes && gatewayMediaInFlight >= 2)
        return;
    if (wantsBytes)
        gatewayMediaInFlight++;
    try {
        let mediaBase64 = rawMsg.mediaBase64;
        let mediaMime = rawMsg.mediaMime;
        if (rawMsg.hasMedia === true && wantsBytes) {
            if (!mediaBase64 && typeof rawMsg.downloadMedia === "function") {
                try {
                    const got = await rawMsg.downloadMedia();
                    if (got && got.data) {
                        mediaBase64 = got.data;
                        mediaMime = got.mimetype || mediaMime;
                    }
                }
                catch (err) {
                    console.warn(`[gateway] media download threw: type=${rawMsg.type} err=${String(err)}`);
                }
            }
            if (mediaBase64) {
                console.log(`[gateway] media ready: type=${rawMsg.type} mime=${mediaMime ?? "unknown"} base64Chars=${mediaBase64.length} bytes≈${Math.floor((mediaBase64.length * 3) / 4)}`);
            }
            else {
                console.warn(`[gateway] media download produced no bytes: type=${rawMsg.type} hasMedia=${rawMsg.hasMedia} — forwarding empty media; the engine will answer the notice line`);
            }
        }
        else if (rawMsg.hasMedia === true) {
            // A photo, a document, a location: the engine names the kind and asks for text, so no bytes.
            console.log(`[gateway] media noted without download: type=${rawMsg.type} mime=${mediaMime ?? "unknown"}`);
        }
        const dto = await normalizeMessageAsync({ ...rawMsg, mediaBase64, mediaMime }, clinicId);
        if (rawMsg.from && dto.phone) {
            savePhoneChatMapping(dto.phone, rawMsg.from);
        }
        if (rawMsg.chatId) {
            savePhoneChatMapping(dto.phone, rawMsg.chatId);
        }
        // A reply goes back to the chat this message came from, and nowhere else (2026-12-14 live: an
        // outbound message landed in a different chat because the phone-to-chat map was stale). The map
        // is a record of what we have seen, never a way to choose a destination.
        const inboundChatId = replyTarget(rawMsg);
        if (!inboundChatId) {
            console.error(`[gateway] REFUSED to reply: the inbound carries no chat id (clinic ${clinicId}, phone ${dto.phone || "unknown"})`);
            return;
        }
        const chatId = inboundChatId;
        const sendInChat = async (text) => {
            assertReplyChat(inboundChatId, chatId);
            if (!text || !text.trim())
                throw new Error("empty_outbound_body");
            // The recipient line is written once, by the sender that actually transmits.
            await sendMessage(chatId, text);
        };
        let replyText;
        // A slow model is a wait, not silence (2026-12-13): a 6-second provider turn left the patient
        // staring at nothing for twelve seconds before the handoff line. One short line while the real
        // answer is still being prepared.
        const slowAck = setTimeout(() => {
            void sendInChat(SLOW_ACK).catch(() => { });
        }, SLOW_ACK_MS);
        try {
            const event = { type: "message.created", payload: dto };
            replyText = (await forwardToEngine(event)).reply;
        }
        catch (err) {
            // Engine gone or the LLM failed — never leave the customer without an answer.
            console.error("[gateway] engine unreachable — sending Arabic fallback:", err);
            replyText = ENGINE_FALLBACK;
        }
        finally {
            clearTimeout(slowAck);
        }
        if (replyText && replyText.trim().length > 0) {
            await sendInChat(replyText);
        }
    }
    finally {
        if (wantsBytes)
            gatewayMediaInFlight--;
    }
}
/**
 * The only legal reply destination: the chat the inbound message itself came from.
 *
 * A saved phone→chat map, a seeded config value or a fuzzy browser lookup is a record of the past,
 * not a destination (2026-12-14: a stale `data/phone_to_chat.json` entry sent a reply to another
 * chat). `from` is the chat the message arrived in; `chatId` is the same conversation when present.
 */
export function replyTarget(rawMsg) {
    const from = typeof rawMsg.from === "string" ? rawMsg.from.trim() : "";
    if (from)
        return from;
    const chatId = typeof rawMsg.chatId === "string" ? rawMsg.chatId.trim() : "";
    return chatId || null;
}
/** Refuse any send whose chat id did not come from an inbound of that same conversation. */
export function assertReplyChat(inboundChatId, targetChatId) {
    if (!inboundChatId || !targetChatId || targetChatId !== inboundChatId) {
        console.error(`[gateway] REFUSED send: target ${targetChatId || "(empty)"} is not the inbound chat ${inboundChatId || "(none)"}`);
        throw new Error("reply_chat_not_from_inbound");
    }
}
/**
 * Decide + run one inbound turn under the defensive gate (ban incident fix 2026-08-10).
 *
 * The gate runs BEFORE any engine work: if the message is fromMe, a group/feed, a
 * history-synced backlog message, or inside the per-chat reply window, it is ignored
 * COMPLETELY — no engine call and no reply, not even the fallback (requirement #5). Only a
 * genuinely new direct chat message reaches `processMessage`. Returns what happened so the
 * outcome is observable in logs and tests.
 */
export async function handleInbound(rawMsg, guard, sendMessage, onAccepted, 
/** True when this chat already has a conversation on record (a prior accepted inbound). */
hasConversation) {
    // A person typing is not the same as WhatsApp speaking (2026-12-17 live: the linked session
    // answered a `notification_template` system event — empty body, nobody behind it — with the
    // empty-message notice, seconds after pairing). Decide on the kind first, so no rule below has
    // to guess whether a body with no words came from a patient.
    const kind = isPatientTyping(rawMsg);
    if (!kind.allowed) {
        // An empty body in a chat that already exists is a patient who sent spaces: the engine names
        // what arrived. An empty body with no conversation behind it is nothing to answer — that is
        // the shape that reached a stranger, so it stays dropped at the gateway (2026-12-17).
        const knownChat = kind.reason === "empty body" && hasConversation?.(rawMsg.from) === true;
        if (!knownChat) {
            console.warn(`[gateway] drop inbound (${kind.reason}) type=${rawMsg.type ?? "unknown"} — no reply sent`);
            return { replySent: false, reason: kind.reason };
        }
    }
    const decision = guard.shouldReply(rawMsg);
    if (!decision.allowed) {
        console.warn(`[gateway] skip inbound (${decision.reason}) — no reply sent`);
        return { replySent: false, reason: decision.reason };
    }
    onAccepted?.(rawMsg);
    await processMessage({ ...rawMsg, chatId: rawMsg.from }, sendMessage);
    return { replySent: true };
}
/**
 * Small RTL pairing page for GET /qr. whatsapp-web.js's `qr` event carries the RAW pairing
 * payload, not an image — a bare JSON response would make a browser tab show opaque text
 * instead of something scannable. The page fetches /qr.json (same-origin, no CORS), renders
 * the payload into a QR canvas with the `qrcode` browser build (CDN; the payload never leaves
 * this machine — only the library JS is fetched remotely), and re-polls while unpaired.
 */
/**
 * The QR renderer (qrcode-generator, MIT — Kazuhiko Arase) served SAME-ORIGIN so the pairing
 * page has zero CDN dependency. whatsapp-web.js emits the RAW pairing string, not an image;
 * this library turns it into a scannable canvas in the browser. The old CDN build for
 * `qrcode@1.5.3` was a 404 + a CommonJS bundle (needs `require`) — it could never run in a
 * browser tab. Localhost must render no matter what the browser can reach externally.
 */
const QR_LIB_JS = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "qrcode.min.js"), "utf8");
const QR_PAGE = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ربط واتساب</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; background: #101418; color: #eee; font-family: system-ui, sans-serif; text-align: center; }
  h1 { font-size: 20px; margin: 0; }
  canvas { background: #fff; padding: 16px; border-radius: 14px; }
  .wait { color: #889; font-size: 15px; }
  .hint { color: #6a7; font-size: 14px; }
</style>
</head>
<body>
  <h1>ربط واتساب</h1>
  <canvas id="qr" hidden></canvas>
  <p id="status" class="wait">بانتظار رمز QR…</p>
  <script src="/qrcode.min.js"></script>
  <script>
    (function () {
      var canvas = document.getElementById("qr");
      var status = document.getElementById("status");
      function poll() {
        fetch("/qr.json").then(function (r) {
          if (r.status === 404) {
            canvas.hidden = true;
            status.textContent = "بانتظار رمز QR…";
            return;
          }
          return r.json().then(function (data) {
            // qrcode-generator global (same-origin, no CDN): typeNumber 0 = auto-size,
            // error-correction M. Draw the dark modules straight onto the canvas.
            var qr = qrcode(0, "M");
            qr.addData(data.qr);
            qr.make();
            var count = qr.getModuleCount();
            var size = 320;
            var pad = 16;
            var cell = (size - pad * 2) / count;
            canvas.hidden = false;
            canvas.width = size;
            canvas.height = size;
            var ctx = canvas.getContext("2d");
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, size, size);
            ctx.fillStyle = "#000";
            for (var row = 0; row < count; row++) {
              for (var col = 0; col < count; col++) {
                if (qr.isDark(row, col)) {
                  ctx.fillRect(pad + col * cell, pad + row * cell, Math.ceil(cell), Math.ceil(cell));
                }
              }
            }
            status.className = "hint";
            status.textContent = "امسح الرمز من واتساب ← الأجهزة المرتبطة";
          });
        }).catch(function () {
          status.textContent = "تعذر الاتصال — أعد المحاولة";
        });
        window.setTimeout(poll, 2000);
      }
      poll();
    })();
  </script>
</body>
</html>`;
/** In test mode, match exact server-supplied identifiers for the verified test account. */
export function allowsTestSender(from, allowedPhone, verifiedLid) {
    if (!/^[1-9]\d{7,14}$/.test(allowedPhone))
        return false;
    return from === `${allowedPhone}@c.us` || from === `${allowedPhone}@s.whatsapp.net`
        || (typeof verifiedLid === "string" && /^[1-9]\d{7,19}@lid$/.test(verifiedLid) && from === verifiedLid);
}
/**
 * The one WhatsApp sender. Every browser send — an inbound reply, a scheduler send, a retry —
 * passes here, so the empty-body refusal and the recipient log cannot be bypassed by a new caller
 * (2026-12-14: a message reached a patient with no body and no record of who received what).
 */
export function createBrowserSender(client) {
    return async (chatId, text) => {
        // An empty message reached a real person on 2026-12-14. Nothing leaves without words.
        if (!text || !String(text).trim()) {
            console.error(`[gateway] REFUSED to send an empty body to ${maskRecipient(chatId)}`);
            throw new Error("empty_outbound_body");
        }
        const testPhone = process.env.WA_TEST_ALLOW_ONLY;
        if (testPhone !== undefined && !allowsTestSender(chatId, testPhone, process.env.WA_TEST_VERIFIED_LID))
            return;
        // Only the exact inbound chat or the exact target returned by the window gate arrives here.
        // Do not redirect a permitted send through a saved/seeded mapping or a fuzzy browser lookup.
        logOutbound(chatId, text, { path: "browser_transport" });
        await client.sendMessage(chatId, text);
    };
}
/**
 * The live inbound pipeline: one raw WhatsApp message in, one gated reply out.
 *
 * This is the body of the `message` event. It is exported so the end-to-end harness can drive the
 * production wiring instead of a lookalike (2026-12-14).
 */
export function createInboundPipeline(deps) {
    /**
     * A message that arrives inside the per-chat reply cooldown is answered late, not dropped
     * (2026-12-14). The cooldown exists so a burst cannot draw a burst of replies; it must not turn
     * a patient's «؟» into silence. Only the newest pending message per chat is kept, so a burst
     * still produces exactly one reply — the answer to the last thing the patient said.
     */
    const pending = new Map();
    const retried = new WeakSet();
    const RETRY_DELAY_MS = 1_700; // REPLY_INTERVAL_MS (1.5s) plus margin
    const run = async (incoming) => {
        let rawMsg = incoming;
        const allowed = process.env.WA_TEST_ALLOW_ONLY;
        if (allowed !== undefined) {
            if (!allowsTestSender(rawMsg.from, allowed, process.env.WA_TEST_VERIFIED_LID)) {
                console.warn("[gateway] test inbound dropped: sender_not_allowlisted");
                return;
            }
            const readyAt = deps.testReadyAt?.() ?? Infinity;
            if (!Number.isFinite(rawMsg.timestamp) || rawMsg.timestamp < readyAt) {
                console.warn("[gateway] test inbound dropped: missing_or_pre_ready_timestamp");
                return;
            }
            // A verified JID is bound to the allowlisted test phone, not a guessed contact number.
            rawMsg = { ...rawMsg, phone: allowed, chatId: rawMsg.from };
        }
        const receivedAt = Number(rawMsg.timestamp) * 1000;
        const account = deps.account();
        if (!account) {
            console.warn("[gateway] drop inbound (no linked account) — no reply sent");
            return;
        }
        if (!insideOutboundWindow(receivedAt)) {
            // History sync and anything older than the reply window is dropped — but never silently:
            // on 2026-12-17 the dropped history and the one bad send could not be told apart without it.
            console.warn(`[gateway] drop inbound (outside the reply window, ts=${rawMsg.timestamp ?? "missing"}) type=${rawMsg.type ?? "unknown"} — no reply sent`);
            return;
        }
        const route = { clinic: deps.clinicId(), scope: `browser:${account}`, transport: "browser" };
        // A hidden-number chat is still a person: with the kind gate in place, a real text from a
        // @lid chat is answered whether or not WhatsApp resolved a dialable phone for it (2026-12-17:
        // the incident came from answering a system event, not from hidden numbers).
        if (process.env.WA_TEST_ALLOW_ONLY === undefined && rawMsg.from.endsWith("@lid")) {
            // Store the verified chat identity on bookings made from hidden-number chats, rather
            // than a guessed dialable alias the outbound gate correctly cannot authorize.
            rawMsg = { ...rawMsg, phone: rawMsg.from };
        }
        const outcome = await handleInbound(rawMsg, deps.guard, async (target, text) => {
            await deps.outbound.deliver({ clinic: route.clinic, route: deps.account() === account ? route : null,
                recipient: target, path: "bot_reply", text });
        }, (accepted) => { deps.outbound.remember(route, accepted.from, receivedAt); }, (chatId) => deps.outbound.hasConversation(route, chatId)).catch((err) => {
            console.error("[gateway] failed to send reply:", err);
            return { replySent: false, reason: "reply_failed" };
        });
        if (outcome && !outcome.replySent && outcome.reason === "rate-limited" && !retried.has(rawMsg)) {
            const key = String(rawMsg.from);
            const previous = pending.get(key);
            if (previous)
                clearTimeout(previous.timer);
            // The burst is answered as one message, in the patient's own words: nothing he said is lost
            // because he said the rest of it half a second later.
            const burst = previous ? `${previous.msg.body ?? ""} ${rawMsg.body ?? ""}`.trim() : rawMsg.body;
            const merged = { ...rawMsg, body: String(burst ?? "").slice(-600) };
            const timer = setTimeout(() => {
                pending.delete(key);
                retried.add(merged);
                void run(merged);
            }, RETRY_DELAY_MS);
            pending.set(key, { timer, msg: merged });
        }
    };
    return run;
}
/**
 * Express surface for the gateway's maintenance endpoints (US2 adds `/internal/send`).
 * Bound to loopback by the caller, so /qr can never be reached from outside the host
 * (research.md R2). `sendMessage` is injected so tests can record/assert sends and the
 * scheduler's POST /internal/send reuses the same WhatsApp sender as inbound replies.
 */
export function createGatewayApp(getQr, sendMessage, clientInstance, pairingTimeoutMs = 25_000, outbound = createOutboundGate(":memory:", Date.now, async (route, to, text) => {
    if (route.transport !== "browser")
        throw Error("Cloud transport not supplied");
    return sendMessage(to, text);
}), browserScope = () => clientInstance?.info?.wid?._serialized) {
    const app = express();
    const testMode = process.env.WA_TEST_ALLOW_ONLY !== undefined;
    let pairingRequestInFlight = false;
    let nextPairingRequestAt = 0;
    // Keep the exact bytes Meta signed: the X-Hub-Signature-256 HMAC is over the raw body.
    app.use(express.json({
        verify: (req, _res, buf) => {
            req.rawBody = buf;
        },
    }));
    // Liveness probe for compose healthcheck + quickstart smoke (T047, research.md R10).
    app.get("/health", healthHandler);
    // A pairing code is a short-lived device credential: explicit token, no caching or logs.
    app.post("/internal/pairing-code", requireInternalToken, async (req, res) => {
        if (testMode) {
            res.sendStatus(403);
            return;
        }
        res.set("Cache-Control", "no-store");
        if (!internalToken()) {
            res.status(503).json({ error: "pairing_requires_internal_token" });
            return;
        }
        const phone = req.body?.phone;
        if (typeof phone !== "string" || !/^[1-9]\d{7,14}$/.test(phone)) {
            res.status(400).json({ error: "international_phone_digits_required" });
            return;
        }
        if (process.env.WHATSAPP_TRANSPORT === "cloud" || !getQr() || typeof clientInstance?.requestPairingCode !== "function") {
            res.status(409).json({ error: "client_not_waiting_to_pair" });
            return;
        }
        const now = Date.now();
        if (pairingRequestInFlight || now < nextPairingRequestAt) {
            res.set("Retry-After", "30").status(429).json({ error: "pairing_request_recent" });
            return;
        }
        nextPairingRequestAt = now + 30_000;
        pairingRequestInFlight = true;
        let timeout;
        try {
            const timedOut = Symbol("pairing timed out");
            const code = await Promise.race([
                clientInstance.requestPairingCode(phone, false),
                new Promise(resolve => { timeout = setTimeout(() => resolve(timedOut), pairingTimeoutMs); }),
            ]);
            if (code === timedOut) {
                nextPairingRequestAt = 0;
                res.status(504).json({ error: "pairing_code_timeout" });
                return;
            }
            if (typeof code !== "string" || !/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/i.test(code)) {
                res.status(502).json({ error: "invalid_pairing_code_response" });
                return;
            }
            res.json({ code });
        }
        catch {
            res.status(502).json({ error: "pairing_code_unavailable" });
        }
        finally {
            clearTimeout(timeout);
            pairingRequestInFlight = false;
        }
    });
    // Raw pairing payload for the HTML page (same-origin fetch). 404 once the session is
    // ready or the client hasn't emitted a QR yet — the page re-polls on that.
    app.get("/qr.json", requireInternalToken, (_req, res) => {
        const qr = testMode ? null : getQr();
        if (!qr) {
            res.status(404).json({ error: "no_qr_available" });
            return;
        }
        res.json({ qr });
    });
    // RTL pairing page: renders the /qr.json payload into a scannable QR (research.md R2).
    app.get("/qr", requireInternalToken, (_req, res) => {
        if (testMode) {
            res.sendStatus(404);
            return;
        }
        res.type("html").send(QR_PAGE);
    });
    // The QR renderer itself, served SAME-ORIGIN (no CDN). `/qr` must always be scannable even
    // when the browser cannot reach an external host — the old CDN script could not (404 + a
    // CommonJS bundle that needs `require`, neither of which a browser tab tolerates).
    app.get("/qrcode.min.js", (_req, res) => {
        res.type("application/javascript").send(QR_LIB_JS);
    });
    // Connection state only (security review M2): the page URL, title and body text of the
    // authenticated WhatsApp tab are gone, along with /debug-run and /debug-dismiss-modal.
    app.get("/debug-session", requireInternalToken, async (_req, res) => {
        try {
            const state = await clientInstance?.getState?.().catch((e) => String(e));
            const info = clientInstance?.info;
            res.json({
                state,
                info: info ? { wid: info.wid?._serialized, pushname: info.pushname } : null,
            });
        }
        catch (err) {
            res.status(500).json({ error: String(err) });
        }
    });
    // Send message to WhatsApp — handles both scheduler reminders AND direct receptionist replies / notifications
    app.post("/internal/send", requireInternalToken, async (req, res) => {
        const body = req.body || {};
        const text = String(body.text ?? body.message ?? "").trim();
        const phone = typeof body.phone === "string" ? body.phone.trim() : "";
        const clinicId = Number.isSafeInteger(body.clinicId) && body.clinicId > 0 ? body.clinicId : 0;
        if (!phone || (!text && body.template === undefined)) {
            res.status(400).json({ error: "phone and text are required" });
            return;
        }
        const source = SEND_PATHS.includes(body.path) && !["bot_reply", "bot_fallback"].includes(body.path) ? body.path : "internal_api";
        const cloud = process.env.WHATSAPP_TRANSPORT === "cloud";
        const pnid = cloud ? process.env.META_PHONE_NUMBER_ID : undefined;
        const engineUrl = process.env.ENGINE_URL;
        const cloudClinic = !testMode && cloud && pnid && engineUrl ? await resolveClinicByPhoneNumberId(pnid, engineUrl) : null;
        let configuredClinic = 0;
        try {
            if (!cloud)
                configuredClinic = gatewayClinicId();
        }
        catch { }
        const account = !cloud && browserScope();
        const route = cloud ? pnid && cloudClinic ? { clinic: Number(cloudClinic.id), scope: `cloud:${pnid}`, transport: "cloud" } : null
            : account && configuredClinic ? { clinic: configuredClinic, scope: `browser:${account}`, transport: "browser" } : null;
        try {
            const result = await outbound.deliver({ clinic: clinicId, route, recipient: phone, path: source, text,
                template: body.template !== undefined, testBlocked: testMode });
            if (!result.ok) {
                // A sender that failed for a reason worth retrying (the transport threw, the provider was
                // down) answers 502 so the scheduler tries again next minute. A refusal that will never
                // succeed on its own — no Cloud API credentials, or credentials that do not own the number —
                // answers 403, because retrying it is just noise (2026-12-14).
                const reason = String(result.reason ?? "");
                const permanent = /CloudCredential(?:sMissing|Mismatch)Error|no_prior_inbound|outbound_|fixture_recipient|cloud_window_closed/.test(reason);
                res.status(permanent ? 403 : 502).json({ error: reason });
                return;
            }
            res.json({ ok: true, ...(cloud ? {} : { targetChat: result.target }), transport: cloud ? "cloud" : "browser", sent: "text" });
        }
        catch {
            res.status(502).json({ error: "send_failed" });
        }
    });
    // Disconnect / Unpair route to allow switching phone numbers
    app.post("/disconnect", requireInternalToken, async (_req, res) => {
        if (testMode) {
            res.sendStatus(403);
            return;
        }
        try {
            if (clientInstance?.logout) {
                await clientInstance.logout();
                res.json({ ok: true, message: "disconnected" });
            }
            else {
                res.status(400).json({ error: "no_client" });
            }
        }
        catch (err) {
            console.warn("[gateway] logout error:", err);
            res.status(500).json({ error: String(err) });
        }
    });
    // Meta Cloud API webhook endpoints (T015-T017, US2).
    // These MUST be publicly reachable (not loopback-only) for Meta to deliver events.
    // In production, the gateway container is published on 0.0.0.0 with the host port mapped.
    // GET /webhook — verification handshake (hub.mode=subscribe, hub.challenge, hub.verify_token)
    app.get("/webhook", handleMetaVerify);
    // POST /webhook — incoming messages from Meta (validated, clinic-resolved, forwarded to engine)
    app.post("/webhook", (req, res) => {
        if (testMode) {
            res.sendStatus(403);
            return;
        }
        return handleMetaWebhook(req, res, outbound);
    });
    return app;
}
// The net under everything else (2026-12-10): a stray rejection is logged and the gateway keeps
// serving; an uncaught exception exits non-zero so the supervisor restarts a clean process.
process.on("unhandledRejection", (reason) => {
    console.error("[gateway] unhandled promise rejection — logged, still serving:", reason);
});
process.on("uncaughtException", (err) => {
    console.error("[gateway] uncaught exception — exiting so the supervisor restarts a clean process:", err);
    process.exit(1);
});
function main() {
    assertLiveTransportRuntime();
    const here = path.dirname(fileURLToPath(import.meta.url));
    config({ path: path.resolve(here, "../../../.env") });
    // Boot gate (2026-12-10): a missing shared secret or a test allowlist left set must stop
    // the process, not silently drop every patient except one number.
    try {
        const report = assertRunSettings({ service: "gateway" });
        for (const warning of report.warnings) {
            console.warn(`[gateway] WARNING: ${describeRunSettingsWarning(warning)}`);
        }
    }
    catch (err) {
        if (err instanceof RunSettingsError) {
            console.error("[FATAL] refusing to start — run settings are not safe for a clinic:");
            for (const issue of err.report.errors)
                console.error(`  - ${issue.key} ${issue.problem}`);
            console.error("See OPERATIONS.md (section 1) for the required settings.");
            process.exit(1);
        }
        throw err;
    }
    const { sessionDir, manualTest: allowlisted, expectedTestAccount } = resolveSessionDir(process.env);
    const port = Number(process.env.GATEWAY_PORT ?? "3010");
    // Loopback by default (research.md R2). The container sets 0.0.0.0 so the host-loopback
    // port publish (`127.0.0.1:3010:3010`) can reach the app — /qr still never leaves the host.
    const bind = process.env.GATEWAY_BIND ?? "127.0.0.1";
    // The receive gate (ban incident fix 2026-08-10, hardened 2026-08-11). Until the session
    // is `ready` (paired) and the message is a fresh direct chat from another person, NOTHING
    // is replied to — not even the fallback. This is what makes the pairing-time history sync
    // harmless. Fix #1: the boundary is only re-fixed on a genuine (re)pairing; a reconnect
    // (a `ready` with no QR in between) must NOT move it.
    const guard = new InboundFilter();
    const pairing = new PairingDetector();
    const outbound = createOutboundGate(process.env.WA_OUTBOUND_DB_PATH || path.resolve(sessionDir, "outbound-proof.sqlite"), Date.now, async (route, to, text) => {
        if (route.transport === "cloud") {
            // Each clinic sends on its own number id with its own token (2026-12-13). No credentials, or
            // credentials that do not own the number this reply was routed through, is a refusal: a
            // patient's confirmation must never leave on another clinic's number.
            const engineUrl = process.env.ENGINE_URL;
            const credentials = engineUrl ? await resolveCloudCredentials(route.clinic, engineUrl) : null;
            return sendClinicCloudText({
                clinic: route.clinic,
                routedPhoneNumberId: route.scope.slice("cloud:".length),
                to,
                text,
                credentials,
            });
        }
        if (`browser:${browserAccount()}` !== route.scope)
            throw Error("WhatsApp account changed before delivery");
        return sendMessage(to, text);
    }, isBlockedLiveRecipient);
    let testReadyAtSeconds = Infinity;
    const bus = {
        onStatus: (status) => {
            const reason = status.reason ? ` (${status.reason})` : "";
            console.log(`[gateway] session status: ${status.state}${reason}`);
            if (status.state === "ready") {
                // Only a real (re)pairing (first boot, or a ready after a QR/logout) re-fixes the
                // boundary and starts the post-pairing drain. A plain reconnect stays put.
                if (pairing.onReady()) {
                    guard.beginPairing();
                    testReadyAtSeconds = Math.ceil(Date.now() / 1000);
                }
            }
            if (status.state === "qr") {
                pairing.onQr(); // unauthenticated → the next ready is a genuine re-pair
            }
            if (status.state === "disconnected") {
                // T034 (US2) will ping the owner (Telegram) here; for now, log + expose /qr.
                pairing.onDisconnected(); // intentionally a no-op: only a QR re-arms a pairing
                console.error("[gateway] WhatsApp disconnected — re-pair via GET /qr");
            }
        },
        // The inbound pipeline lives in one exported function so the production wiring and the
        // end-to-end harness run the same code (2026-12-14): a harness that re-implements this is
        // exactly how a green suite missed three live faults.
        onMessage: createInboundPipeline({
            guard,
            outbound,
            account: () => browserAccount(),
            clinicId: () => gatewayClinicId(),
            testReadyAt: () => testReadyAtSeconds,
        }),
    };
    const { client, getQr, stopTimers } = createGatewayClient(sessionDir, bus);
    const browserAccount = () => {
        const wid = client.info?.wid?._serialized;
        return allowlisted && wid !== `${expectedTestAccount}@c.us` ? undefined : wid;
    };
    // One WhatsApp sender for BOTH inbound replies and the scheduler's /internal/send (US2).
    const sendMessage = createBrowserSender(client);
    const app = createGatewayApp(getQr, sendMessage, client, undefined, outbound, browserAccount);
    const server = app.listen(port, bind, () => {
        const reach = bind === "0.0.0.0" ? "all interfaces" : "loopback-only";
        console.log(`[gateway] HTTP (${reach}) on :${port} — /health, /qr`);
    });
    // Clear stale Chromium singleton locks left behind after an abrupt shutdown (docker compose
    // down kills Chrome mid-session, leaving lock files in the persistent wa-session volume).
    // Without removal, the next Chrome launch fails with Code: 21.
    clearStaleLocks(sessionDir);
    client
        .initialize()
        .then(() => console.log("[gateway] WhatsApp client ready"))
        .catch((err) => {
        console.error("[gateway] WhatsApp client failed to initialize:", err);
        process.exitCode = 1;
    });
    const shutdown = async () => {
        server.close();
        // Stop the pollers first, so nothing schedules work while the client is being torn down and
        // the process can actually exit (2026-12-11 round 25).
        stopTimers();
        // Await the teardown, but never wait on it forever (2026-12-11 round 26): destroy() can sit on
        // a socket that is already half-closed, and a signal handler that never returns is a process
        // that has to be killed. Two seconds, then exit anyway.
        const destroyed = client.destroy().catch(() => undefined);
        let cap;
        const capped = new Promise((resolve) => {
            cap = setTimeout(resolve, 2000);
        });
        try {
            await Promise.race([destroyed, capped]);
        }
        finally {
            if (cap)
                clearTimeout(cap);
        }
    };
    const onSignal = () => {
        void shutdown().finally(() => {
            process.exit(0);
        });
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
}
// Boot only when run as the entrypoint (`tsx watch src/index.ts`) — importing this module
// from a test must stay side-effect-free.
if (process.argv[1] !== undefined && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
    main();
}
