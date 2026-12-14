/**
 * Shared internal contracts, per contracts/wa-events.md.
 *
 * The gateway is the only service that touches the WhatsApp client; it normalizes
 * every client event into these DTOs and posts them to the engine over localhost.
 * This module is the seam the Meta Business API transport will honor later
 * (research.md R1) — a transport change never touches the engine.
 */
import { z } from "zod";

// ── Gateway → Engine events ──────────────────────────────────────────────────

export const waMessageKindSchema = z.enum(["text", "voice", "image"]);
export type WaMessageKind = z.infer<typeof waMessageKindSchema>;

/** The only customer-facing event for the MVP (wa-events.md). */
export const messageCreatedSchema = z.object({
  /**
   * The clinic this message arrived on, resolved by the gateway from the WhatsApp number.
   * The engine requires it for patient traffic and refuses missing or unknown clinic IDs.
   */
  clinic_id: z.number().int().positive().optional(),
  phone: z.string(), // WA chat remote number
  msgText: z.string().optional(), // undefined when media
  isMedia: z.boolean(),
  kind: waMessageKindSchema,
  mediaBase64: z.string().optional(),
  mediaMime: z.string().optional(),
  ts: z.string(), // UTC ISO-8601
});
export type MessageCreated = z.infer<typeof messageCreatedSchema>;

/** Gateway lifecycle events — maintenance, never forwarded to the customer. */
export const sessionStatusSchema = z.object({
  state: z.enum(["qr", "ready", "disconnected"]),
  reason: z.string().optional(),
  qrUrl: z.string().optional(),
});
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const engineUnreachableSchema = z.object({}).strict();
export type EngineUnreachable = z.infer<typeof engineUnreachableSchema>;

export const internalEventTypeSchema = z.enum([
  "message.created",
  "session.status",
  "engine.unreachable",
]);
export type InternalEventType = z.infer<typeof internalEventTypeSchema>;

export const internalEventSchema = z.object({
  type: internalEventTypeSchema,
  payload: z.unknown(),
});
export type InternalEvent<T = unknown> = { type: InternalEventType; payload: T };

// ── Engine → gateway response ────────────────────────────────────────────────

export const engineReplySchema = z.object({ reply: z.string() });
export type EngineReply = z.infer<typeof engineReplySchema>;

// ── Scheduler → gateway (reminder dispatch, wired in US2 / T033) ─────────────

/** Scheduler-to-gateway text. The gateway independently enforces recipient policy. */
export const reminderSendSchema = z.object({
  clinicId: z.number().int().positive(),
  path: z.literal("reminder"),
  phone: z.string(),
  text: z.string(),
  appointmentId: z.string(),
  scheduledFor: z.string(), // UTC ISO-8601 the reminder leads to
});
export type ReminderSend = z.infer<typeof reminderSendSchema>;