/**
 * Shared internal contracts, per contracts/wa-events.md.
 *
 * The gateway is the only service that touches the WhatsApp client; it normalizes
 * every client event into these DTOs and posts them to the engine over localhost.
 * This module is the seam the Meta Business API transport will honor later
 * (research.md R1) — a transport change never touches the engine.
 */
import { z } from "zod";
export declare const waMessageKindSchema: z.ZodEnum<{
    text: "text";
    voice: "voice";
    image: "image";
}>;
export type WaMessageKind = z.infer<typeof waMessageKindSchema>;
/** The only customer-facing event for the MVP (wa-events.md). */
export declare const messageCreatedSchema: z.ZodObject<{
    clinic_id: z.ZodOptional<z.ZodNumber>;
    phone: z.ZodString;
    msgText: z.ZodOptional<z.ZodString>;
    isMedia: z.ZodBoolean;
    kind: z.ZodEnum<{
        text: "text";
        voice: "voice";
        image: "image";
    }>;
    mediaBase64: z.ZodOptional<z.ZodString>;
    mediaMime: z.ZodOptional<z.ZodString>;
    ts: z.ZodString;
}, z.core.$strip>;
export type MessageCreated = z.infer<typeof messageCreatedSchema>;
/** Gateway lifecycle events — maintenance, never forwarded to the customer. */
export declare const sessionStatusSchema: z.ZodObject<{
    state: z.ZodEnum<{
        qr: "qr";
        ready: "ready";
        disconnected: "disconnected";
    }>;
    reason: z.ZodOptional<z.ZodString>;
    qrUrl: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type SessionStatus = z.infer<typeof sessionStatusSchema>;
export declare const engineUnreachableSchema: z.ZodObject<{}, z.core.$strict>;
export type EngineUnreachable = z.infer<typeof engineUnreachableSchema>;
export declare const internalEventTypeSchema: z.ZodEnum<{
    "message.created": "message.created";
    "session.status": "session.status";
    "engine.unreachable": "engine.unreachable";
}>;
export type InternalEventType = z.infer<typeof internalEventTypeSchema>;
export declare const internalEventSchema: z.ZodObject<{
    type: z.ZodEnum<{
        "message.created": "message.created";
        "session.status": "session.status";
        "engine.unreachable": "engine.unreachable";
    }>;
    payload: z.ZodUnknown;
}, z.core.$strip>;
export type InternalEvent<T = unknown> = {
    type: InternalEventType;
    payload: T;
};
export declare const engineReplySchema: z.ZodObject<{
    reply: z.ZodString;
}, z.core.$strip>;
export type EngineReply = z.infer<typeof engineReplySchema>;
/** Scheduler-to-gateway text. The gateway independently enforces recipient policy. */
export declare const reminderSendSchema: z.ZodObject<{
    clinicId: z.ZodNumber;
    path: z.ZodLiteral<"reminder">;
    phone: z.ZodString;
    text: z.ZodString;
    appointmentId: z.ZodString;
    scheduledFor: z.ZodString;
}, z.core.$strip>;
export type ReminderSend = z.infer<typeof reminderSendSchema>;
