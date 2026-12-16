/**
 * Gateway → Engine bridge (T026, US1, contracts/wa-events.md).
 *
 * The gateway is the ONLY service that touches the WhatsApp client (wa-events.md). It
 * normalizes each raw whatsapp-web.js message into the internal `message.created` DTO and
 * forwards it over the loopback to the engine's `/internal/event` route. The gateway never
 * inspects message *content* — intent, booking, and the reply all live in the engine.
 *
 * `forwardToEngine` is the one call the gateway blocks on per turn: on ANY engine/LLM
 * failure the engine still returns a sanitized Arabic reply, so the customer always sees a
 * clean message (contracts/wa-events.md, constitution V).
 */
import {
  internalEventSchema,
  engineReplySchema,
  messageCreatedSchema,
  type EngineReply,
  type InternalEvent,
  type MessageCreated,
} from "@ai-front-desk/contracts";
import { internalHeaders } from "./internalAuth.js";

/** A raw whatsapp-web.js-shaped message exactly as `client.on('message')` yields it. */
export interface WaMessage {
  from: string;
  chatId?: string;
  phone?: string;
  contactName?: string;
  body?: string;
  hasMedia?: boolean;
  type?: string;
  timestamp?: number;
  /** True when the linked number itself sent the message — must never be replied to. */
  fromMe?: boolean;
  /** whatsapp-web.js group flag — the receive gate ignores groups. */
  isGroupMsg?: boolean;
  downloadMedia?: () => Promise<{ mimetype: string; data: string } | null | undefined>;
  mediaBase64?: string;
  mediaMime?: string;
}

function classifyKind(type: string | undefined): "text" | "voice" | "image" {
  if (type === "image" || type === "sticker") return "image";
  if (type === "voice" || type === "audio" || type === "ptt") return "voice";
  return "text";
}

/**
 * Cast a raw WhatsApp client message into the internal `message.created` DTO.
 */
export function normalizeMessage(wa: WaMessage, clinicId?: number): MessageCreated {
  const kind = classifyKind(wa.type);
  const isMedia = wa.hasMedia === true || kind !== "text";
  const ts = wa.timestamp ? new Date(wa.timestamp * 1000).toISOString() : new Date().toISOString();
  return messageCreatedSchema.parse({
    ...(clinicId ? { clinic_id: clinicId } : {}),
    phone: (wa.phone || wa.from).replace(/@(c\.us|s\.whatsapp\.net)$/, ""),
    msgText: isMedia ? undefined : wa.body,
    isMedia,
    kind,
    mediaBase64: wa.mediaBase64,
    mediaMime: wa.mediaMime,
    ts,
  });
}

/**
 * Normalization for incoming messages (media messages are flagged without blocking downloads).
 */
export async function normalizeMessageAsync(wa: WaMessage, clinicId?: number): Promise<MessageCreated> {
  return normalizeMessage(wa, clinicId);
}

const BURST_ACK = "لحظة واحدة، بجهزلك الرد.";
/** Longest a burst retry waits before answering with the short line instead. */
const MAX_RETRY_WAIT_MS = 8_000;
/**
 * One short line per patient per window, never one per message: a patient who is throttled for a
 * burst must not get an automatic reply for every message in it (2026-12-13).
 */
const BURST_ACK_WINDOW_MS = 60_000;
const lastBurstAckAt = new Map<string, number>();

function burstAckAllowed(phone: string): boolean {
  const now = Date.now();
  if (now - (lastBurstAckAt.get(phone) ?? 0) < BURST_ACK_WINDOW_MS) return false;
  lastBurstAckAt.set(phone, now);
  if (lastBurstAckAt.size > 5000) lastBurstAckAt.clear();
  return true;
}

async function postEvent(base: string, event: InternalEvent<MessageCreated>): Promise<Response> {
  return fetch(`${base}/internal/event`, {
    method: "POST",
    // The engine guards /internal/event with the shared secret (INTERNAL_API_TOKEN).
    headers: { "Content-Type": "application/json", ...internalHeaders() },
    body: JSON.stringify(event),
  });
}

/**
 * Post the internal event to the engine (`http://engine:3000/internal/event`, over
 * loopback-only in production) and return the engine's `{reply}`. The reply is the exact
 * Arabic text to send back to WhatsApp.
 */
export async function forwardToEngine(event: InternalEvent<MessageCreated>): Promise<EngineReply> {
  const base = process.env.ENGINE_URL;
  if (!base) {
    throw new Error("ENGINE_URL is not set — cannot forward to the engine");
  }
  // Contract-validate the event before leaving the gateway (never forward a malformed DTO).
  internalEventSchema.parse(event);
  let res = await postEvent(base, event);
  // A burst limit is a wait, not a dropped message (2026-12-13). The engine's per-sender bucket
  // answers 429 with Retry-After, and this used to return an empty reply: the patient's message
  // vanished mid-conversation with no answer and nothing said. Wait the interval out once, retry,
  // and if the retry is throttled too, say so instead of going silent.
  if (res.status === 429) {
    const after = Number(res.headers.get("retry-after") ?? "2");
    const waitMs = Math.min(Math.max(Number.isFinite(after) ? after : 2, 1) * 1000, MAX_RETRY_WAIT_MS);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    res = await postEvent(base, event);
    if (res.status === 429) return { reply: burstAckAllowed(event.payload.phone) ? BURST_ACK : "" };
  }
  // These are deliberate limits, not an outage. For an oversized note, explain how the patient can retry.
  if (res.status === 413) return { reply: "الرسالة كبيرة شوية. ابعت فويس أقصر أو اكتب رسالتك هنا." };
  if (!res.ok) {
    throw new Error(`engine returned HTTP ${res.status}`);
  }
  return engineReplySchema.parse(await res.json());
}