/**
 * Defensive inbound-message gate (fix for the WhatsApp ban incident 2026-08-10, hardened
 * 2026-08-11 after the recurrence).
 *
 * WhatsApp Web syncs recent chat history when a new device pairs, and whatsapp-web.js
 * surfaces that history as ordinary `message` events. Before this gate the gateway
 * replied to EVERY such event — so the pairing-time history sync alone produced ~10
 * auto-replies to real contacts (and an engine outage made them all error fallbacks).
 *
 * The rule is now strict and receive-only: the gateway replies ONLY to a direct (private)
 * chat message that (a) is not from our own number, (b) was actually sent after the session
 * became `ready` (with a small grace for clock skew / messages sent moments before pairing),
 * and (c) is not within the per-chat reply window, AND (d) is not inside the post-pairing
 * drain window. Everything else — whether the engine is up or down — is ignored with NO
 * reply at all.
 *
 * Two further hardening rules from the 2026-08-11 recurrence (the incident where 3
 * history-synced `@lid` messages got fallback replies AND a real "السلام عليكم" got none):
 *
 *   Fix #1 (fixed boundary): the backlog boundary may only be (re)set on a genuine pairing.
 *     `PairingDetector` marks the first `ready` and any `ready` that follows a QR as a real
 *     pairing; a reconnect with no QR in between leaves the boundary exactly where it was.
 *     Before this, every `ready` — including a mid-session reconnect — moved the boundary
 *     forward, re-classifying a real message as history-backlog and silently dropping it.
 *   Fix #2 (pairing drain): `beginPairing()` starts a DRAIN_WINDOW_MS window during which
 *     NOTHING is replied to, no matter how fresh a message's timestamp looks. History-sync
 *     messages can carry timestamps as recent as the pairing instant, which the backlog
 *     grace would otherwise let through; the drain waits the sync out instead.
 *
 * All of this is pure and clock-injected so it is unit-testable without WhatsApp, Chromium,
 * or the engine (test/receiveFilter.test.ts).
 */
export interface InboundMessage {
  /** WhatsApp chat id, e.g. `2010…@c.us` (private), `…@g.us` (group), etc. */
  from: string;
  /** UNIX epoch in SECONDS (whatsapp-web.js convention). Absent → cannot prove freshness. */
  timestamp?: number;
  /** True when the message was sent by the linked number itself (our own outbound). */
  fromMe?: boolean;
  /** whatsapp-web.js group flag — belt-and-braces alongside the `@g.us` chat-id check. */
  isGroupMsg?: boolean;
}

export interface FilterDecision {
  allowed: boolean;
  reason: string;
}

/**
 * Tolerance: a genuinely-new message can reach us a few seconds after it was sent (and a
 * contact may write moments BEFORE we pair). Messages this close to the ready boundary on
 * either side are still treated as fresh. Anything older is the pairing-time history sync.
 */
export const BACKLOG_GRACE_MS = 30_000;

/** Reject impossible future timestamps (e.g. a mis-synced clock) instead of trusting them. */
export const FUTURE_SKEW_MS = 5 * 60_000;

/** Per-chat cooldown: one reply per chat per window (anti-burst / anti-dup). 1.5s allows natural rapid replies. */
export const REPLY_INTERVAL_MS = 1_500;

/** Post-pairing drain window: 5s drain so history-sync messages during pairing are completely ignored. */
export const DRAIN_WINDOW_MS = 5_000;

/**
 * Only direct 1:1 chats are replyable. Groups (`@g.us`), broadcasts (`@broadcast`),
 * newsletters (`@newsletter`) and status feeds (`@status`) are never replied to.
 * `@lid` is WhatsApp's newer private-contact id format — still a real person.
 */
export function normalizeJid(rawJid: unknown): string {
  if (!rawJid) return "";
  if (typeof rawJid === "string") return rawJid;
  if (typeof rawJid === "object" && rawJid !== null) {
    const obj = rawJid as any;
    if (typeof obj._serialized === "string") return obj._serialized;
    if (typeof obj.user === "string" && typeof obj.server === "string") return `${obj.user}@${obj.server}`;
  }
  return String(rawJid);
}

/**
 * A message identity that does not depend on which shape the page object hands over.
 *
 * whatsapp-web.js gives the same message as `id._serialized` on one path and as a bare
 * `{id, remote}` on another. Keying the duplicate guard on either one alone let the same
 * patient message be delivered twice (2026-12-11 live run: two replies to one message and
 * the thread advanced two steps). The key is remote + numeric id, which both shapes carry.
 */
export function stableMessageKey(msg: {
  id?: unknown;
  chatId?: string;
  from?: string;
  timestamp?: number;
}): string {
  const chat =
    (typeof msg.chatId === "string" && msg.chatId) || (typeof msg.from === "string" && msg.from) || "";
  const raw = msg.id as any;
  if (raw && typeof raw === "object") {
    const numeric = typeof raw.id === "string" ? raw.id : "";
    const remote = normalizeJid(raw.remote) || normalizeJid(chat);
    if (numeric && remote) return `${remote}:${numeric}`;
    if (typeof raw._serialized === "string" && raw._serialized) return raw._serialized;
  }
  if (typeof raw === "string" && raw) return raw;
  return chat && msg.timestamp ? `${chat}:${msg.timestamp}` : "";
}

export function isDirectPrivateChat(rawFrom: unknown): boolean {
  const from = normalizeJid(rawFrom);
  if (!from) return false;
  if (from.endsWith("@g.us") || from.includes("@broadcast") || from.includes("@newsletter") || from === "status@broadcast") {
    return false;
  }
  return from.includes("@c.us") || from.includes("@lid") || from.includes("@s.whatsapp.net");
}

/**
 * The backlog lock (requirement #3, the core of the fix). Records the instant the session
 * became `ready` and refuses any message whose own timestamp predates that boundary by
 * more than the grace window — i.e. any message that existed before pairing.
 */
export class BacklogGuard {
  private readyAtMs: number | null = null;
  constructor(private readonly now: () => number) {}

  isReady(): boolean {
    return this.readyAtMs !== null;
  }

  /** Mark the pairing boundary (`ready` event). `atMs` defaults to the injected clock. */
  setReadyAt(atMs: number = this.now()): void {
    this.readyAtMs = atMs;
  }

  isFresh(msg: InboundMessage): FilterDecision {
    if (this.readyAtMs === null) {
      return { allowed: false, reason: "session-not-ready" };
    }
    if (msg.timestamp === undefined) {
      return { allowed: false, reason: "missing-timestamp" };
    }
    const sentAtMs = msg.timestamp * 1000;
    if (sentAtMs < this.readyAtMs - BACKLOG_GRACE_MS) {
      return { allowed: false, reason: "backlog (timestamp before session start)" };
    }
    if (sentAtMs > this.now() + FUTURE_SKEW_MS) {
      return { allowed: false, reason: "future timestamp" };
    }
    return { allowed: true, reason: "fresh" };
  }
}

/**
 * Per-chat reply cooldown (requirement #4): at most one reply per chat per window, so a
 * burst of messages from one contact cannot trigger a burst of replies.
 */
export class ReplyRateLimiter {
  private lastReplyAtMs = new Map<string, number>();
  constructor(private readonly now: () => number) {}

  allow(chatId: string): boolean {
    const now = this.now();
    const last = this.lastReplyAtMs.get(chatId) ?? 0;
    if (now - last < REPLY_INTERVAL_MS) return false;
    this.lastReplyAtMs.set(chatId, now);
    return true;
  }
}

/**
 * Fix #1 (2026-08-11): tells a plain reconnect apart from a genuine (re)pairing, so the
 * backlog boundary that locks out history-sync is fixed ONCE and never moves on reconnects.
 *
 * whatsapp-web.js fires `ready` once per authentication, and again on every reconnect. The
 * first fire after a QR (or on first boot) is a real pairing — history sync streams right
 * after it, and the boundary + drain must be (re)set. A later `ready` with NO QR in between
 * is just a network reconnect to the same session: moving the boundary there is exactly the
 * bug that re-classified a real message as backlog (the "السلام عليكم got no reply" case).
 *
 * The signal that separates the two is the QR: the session only shows a QR when
 * authentication is genuinely lost. A transient disconnect that reconnects (no QR) must
 * keep the boundary put — hence `onDisconnected` is intentionally a no-op.
 */
export class PairingDetector {
  private sawQrSinceReady = true; // the very first ready of a process always counts

  /** A QR was emitted → the session is unauthenticated → the next ready is a re-pair. */
  onQr(): void {
    this.sawQrSinceReady = true;
  }

  /**
   * Session dropped. Deliberately does NOT re-arm the pairing: only a QR proves the auth was
   * lost. A transient disconnect that reconnects to the same saved session must preserve the
   * original boundary. Present for self-documentation at the call site.
   */
  onDisconnected(): void {}

  /** Returns true exactly when this `ready` is a genuine (re)pairing. */
  onReady(): boolean {
    const pairing = this.sawQrSinceReady;
    this.sawQrSinceReady = false;
    return pairing;
  }
}

/**
 * Composed receive gate. Call `beginPairing()` on a genuine (re)pairing `ready` event (fixes
 * #1 + #2), then run every inbound message through `shouldReply()` BEFORE any engine work:
 * a rejection means ignore the message entirely — no engine call, no reply, not even the
 * fallback (requirement #5).
 */
/**
 * Message kinds a person sends on purpose. Everything else WhatsApp emits is machinery.
 *
 * 2026-12-17 live: the freshly paired session answered a `notification_template` event — a
 * system notice with no body and no author — with the engine's empty-message line, and that
 * line reached a stranger's chat seconds after pairing. The guard below had asked only
 * "is this fresh and direct", never "is this a person typing". These are the types a patient
 * actually produces; the engine already names each of them deliberately (`mediaNotice`,
 * `mediaReviewNotice`, the voice-note path), so they are allowed through.
 */
export const PATIENT_MESSAGE_TYPES = new Set([
  "chat",
  "image",
  "video",
  "audio",
  "ptt",
  "voice",
  "document",
  "sticker",
  "location",
  "vcard",
  "contact_card",
]);

/** Zero-width marks and spaces: a body made only of these carries no words. */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff]/g;

/**
 * Decide whether an inbound event is a person writing, before any engine work.
 *
 * A type outside `PATIENT_MESSAGE_TYPES` (notification_template, biz_content_placeholder,
 * revoked, groups_v4_invite, interactive, e2e_notification, call_log …) is a system event and
 * is never answered, whatever its body looks like. A plain text with no words — empty, spaces,
 * or zero-width marks only — never starts a conversation either.
 */
export function isPatientTyping(msg: {
  type?: string;
  body?: string;
  hasMedia?: boolean;
}): FilterDecision {
  const type = String(msg.type ?? "").trim();
  if (type && !PATIENT_MESSAGE_TYPES.has(type)) {
    return { allowed: false, reason: `system event (type=${type})` };
  }
  const words = String(msg.body ?? "").replace(INVISIBLE, "").trim();
  if (words.length > 0) return { allowed: true, reason: "ok" };
  // A deliberate non-text kind (photo, voice note, sticker, location) carries no body by design.
  if (type && type !== "chat") return { allowed: true, reason: "ok" };
  return { allowed: false, reason: "empty body" };
}

export class InboundFilter {
  private readonly backlog: BacklogGuard;
  private readonly rate: ReplyRateLimiter;
  private readonly now: () => number;
  private drainUntilMs: number | null = null;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.backlog = new BacklogGuard(now);
    this.rate = new ReplyRateLimiter(now);
  }

  setReadyAt(atMs?: number): void {
    this.backlog.setReadyAt(atMs);
  }

  /**
   * The ONLY entry used for a genuine pairing (fixes #1 + #2). Re-fixes the backlog boundary
   * AND starts the post-pairing drain in one step — call this from the `ready` handler only
   * when `PairingDetector.onReady()` says it is a real (re)pair, never on a reconnect.
   */
  beginPairing(atMs: number = this.now()): void {
    this.backlog.setReadyAt(atMs);
    this.drainUntilMs = atMs + DRAIN_WINDOW_MS;
  }

  /** True while the post-pairing history-sync drain is active (see DRAIN_WINDOW_MS). */
  isDraining(now: number = this.now()): boolean {
    // Inclusive of the boundary instant: a message arriving exactly DRAIN_WINDOW_MS after
    // pairing is still history sync far more often than it is a real patient.
    return this.drainUntilMs !== null && now <= this.drainUntilMs;
  }

  shouldReply(msg: InboundMessage): FilterDecision {
    if (msg.fromMe) {
      return { allowed: false, reason: "from-me" };
    }
    if (msg.isGroupMsg || !isDirectPrivateChat(msg.from)) {
      return { allowed: false, reason: "not-direct-chat (group/broadcast/status/non-private)" };
    }
    if (this.isDraining()) {
      // Fix #2: during the drain we suppress even a fresh-looking message — a history-synced
      // message carries a timestamp as recent as the pairing instant and would otherwise slip
      // through the 30s backlog grace (the 3-message auto-reply incident).
      return { allowed: false, reason: "draining (history sync in progress)" };
    }
    const fresh = this.backlog.isFresh(msg);
    if (!fresh.allowed) {
      return fresh;
    }
    if (!this.rate.allow(msg.from)) {
      return { allowed: false, reason: "rate-limited" };
    }
    return { allowed: true, reason: "ok" };
  }
}
