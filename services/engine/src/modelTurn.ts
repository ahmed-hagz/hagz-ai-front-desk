/**
 * The model-first turn (2026-12-18, model-first plan sections 1 and 3).
 *
 * The model reads the patient's words and decides what they want. It cannot state a fact it was not
 * given, and it cannot write a booking: it calls the tools, and every time, price or booking in the
 * reply must be traceable to a tool result from this same turn. Anything else is stripped before the
 * reply leaves.
 *
 * Nothing here replaces the deterministic guards of plan section 3 — the inbound kind gate, the
 * outbound proof gate, the empty-body rule, the queue and the rate limits all stay where they are.
 * This is only the turn: what the model sees, what it may call, and what may go out.
 */
import { getFallbackReply, LLM_MODEL } from "./llm.js";
import { CLINIC_TOOLS, runClinicTool, type ToolContext } from "./modelTools.js";
import { buildFactBlock, renderFactBlock, type ConversationTurn } from "./factLayer.js";
import type { Clinic } from "./db/clinic.js";
import { engineNowMs } from "@ai-front-desk/contracts";

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface ModelTurnResult {
  reply: string;
  toolCalls: ToolCallRecord[];
  appointmentId: string | null;
  cancelled: boolean;
  providerFailed: boolean;
  /** What the guard took out of the model's draft, for the audit trail. */
  stripped: string[];
}

const MAX_TOOL_ROUNDS = 4;

const SYSTEM_PROMPT = [
  "You are the front desk of a clinic, answering patients on WhatsApp in their own language.",
  "Arabic patients get Arabic, English patients get English, and you match the register they use.",
  "",
  "THE FACTS: everything you may say about this clinic is in the block below or comes back from a tool call.",
  "- A field marked not_recorded was never written down. Say you do not know, and call escalate_to_staff so the team answers.",
  "- Never state a time, a price, a doctor's name or a booking that did not come from a tool result in this turn.",
  "- not available (busy or closed) and not recorded (nobody wrote it down) are different answers. Treat them differently.",
  "",
  "BOOKINGS: you cannot write one yourself. To book, call book_appointment and only tell the patient they are booked once it returns ok with an appointment_id. To cancel or move one, call the tool. If a tool fails, say what actually happened.",
  "",
  "STYLE: short, warm, concrete. Answer the question that was asked before anything else. One question at a time when you need something. Never invent, never pad, never ask for information you already have.",
].join("\n");

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

function llmEndpoint(): { url: string; key: string; model: string } {
  const base = (process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const key = process.env.LLM_API_KEY ?? "";
  const model = process.env.LLM_MODEL ?? LLM_MODEL;
  return { url: `${base}/chat/completions`, key, model };
}

async function callModel(messages: ChatMessage[]): Promise<{ content: string; toolCalls: Array<{ id: string; name: string; args: string }> } | null> {
  const { url, key, model } = llmEndpoint();
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        tools: CLINIC_TOOLS,
        tool_choice: "auto",
        temperature: 0.2,
        max_tokens: 600,
      }),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let payload: any;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const message = payload?.choices?.[0]?.message;
  if (!message) return null;
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls
        .filter((call: any) => call?.function?.name)
        .map((call: any) => ({
          id: String(call.id ?? ""),
          name: String(call.function.name),
          args: String(call.function.arguments ?? "{}"),
        }))
    : [];
  const content = typeof message.content === "string" ? message.content : "";
  if (!content.trim() && toolCalls.length === 0) return null;
  return { content, toolCalls };
}

function collectAllowed(result: unknown, into: { times: Set<string>; prices: Set<string> }): void {
  const walk = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      for (const match of value.matchAll(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g)) {
        into.times.add(`${match[1].padStart(2, "0")}:${match[2]}`);
      }
      return;
    }
    if (typeof value === "number") {
      into.prices.add(String(value));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value === "object") {
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (/price|amount/i.test(key) && (typeof inner === "string" || typeof inner === "number")) {
          into.prices.add(String(inner));
        }
        walk(inner);
      }
    }
  };
  walk(result);
}

const BOOKING_CLAIM =
  /(?:تم\s+(?:حجز|تأكيد)\s*(?:الموعد|الحجز|حجزك|موعدك)?|حجزتلك|حجزت\s+لك|your\s+(?:booking|appointment)\s+(?:is|has been)\s+(?:confirmed|booked)|I(?:'ve| have)?\s+booked)/i;
const CANCEL_CLAIM = /(?:تم\s+إلغاء|اتلغى|لغيت\s+الحجز|your\s+appointment\s+(?:is|has been)\s+cancelled|I(?:'ve| have)?\s+cancelled)/i;
const TIME_MENTION = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g;
const PRICE_MENTION = /(\d[\d,]*)\s*(?:جنيه|ج\.م|EGP|E£|LE|pounds?|USD)/gi;

function sentences(text: string): string[] {
  return String(text ?? "")
    .split(/(?<=[.!?؟])\s+|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Nothing goes out that this turn's tool results do not carry. A time, a price, or a claim that a
 * booking exists is dropped sentence by sentence; if the whole reply was unsupported, the patient
 * hears an honest line instead of a confident invention.
 */
export function enforceBackedFacts(
  reply: string,
  toolCalls: ToolCallRecord[],
  lang: "ar" | "en",
): { reply: string; stripped: string[] } {
  const allowed = { times: new Set<string>(), prices: new Set<string>() };
  for (const call of toolCalls) collectAllowed(call.result, allowed);
  const booked = toolCalls.some(
    (call) => call.name === "book_appointment" && (call.result as { ok?: boolean; appointment_id?: string })?.ok === true &&
      Boolean((call.result as { appointment_id?: string }).appointment_id),
  );
  const cancelled = toolCalls.some(
    (call) => call.name === "cancel_appointment" && (call.result as { ok?: boolean })?.ok === true,
  );
  const stripped: string[] = [];
  const kept: string[] = [];
  for (const sentence of sentences(reply)) {
    let drop = false;
    for (const match of sentence.matchAll(TIME_MENTION)) {
      const time = `${match[1].padStart(2, "0")}:${match[2]}`;
      if (!allowed.times.has(time)) {
        drop = true;
        stripped.push(`time:${time}`);
      }
    }
    for (const match of sentence.matchAll(PRICE_MENTION)) {
      const price = match[1].replace(/,/g, "");
      if (!allowed.prices.has(price)) {
        drop = true;
        stripped.push(`price:${price}`);
      }
    }
    if (BOOKING_CLAIM.test(sentence) && !booked) {
      drop = true;
      stripped.push("booking_claim");
    }
    if (CANCEL_CLAIM.test(sentence) && !cancelled) {
      drop = true;
      stripped.push("cancel_claim");
    }
    if (!drop) kept.push(sentence);
  }
  if (kept.length) return { reply: kept.join(" "), stripped };
  const safe = lang === "ar"
    ? "معلش، مش عايز أقول حاجة مش متأكد منها. تحب أراجعلك المواعيد المتاحة؟"
    : "Sorry, I don't want to tell you something I'm not sure of. Shall I check the available times for you?";
  return { reply: safe, stripped };
}

export interface ModelTurnOptions {
  /** Injected in tests so the model can be a stub without a network. */
  callModelImpl?: typeof callModel;
  now?: Date;
  /** Identifies this turn, so a tool result can be told apart from the previous turn's. */
  turnId?: string;
}

/** One model-first turn: facts in, tools called, a reply that is checked before it leaves. */
export async function runModelFirstTurn(
  clinic: Clinic,
  phone: string,
  patientText: string,
  history: ConversationTurn[],
  options: ModelTurnOptions = {},
): Promise<ModelTurnResult> {
  const now = options.now ?? new Date(engineNowMs());
  const facts = buildFactBlock(clinic, phone, history, now);
  const lang: "ar" | "en" = /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en";
  const messages: ChatMessage[] = [
    { role: "system", content: `${SYSTEM_PROMPT}\n\n${renderFactBlock(facts)}` },
    ...facts.conversation.map((turn) => ({ role: turn.role, content: turn.content }) as ChatMessage),
    { role: "user", content: patientText },
  ];
  const toolCalls: ToolCallRecord[] = [];
  const turnId = options.turnId ?? `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx: ToolContext = { clinicId: clinic.id, phone, turnId };
  const call = options.callModelImpl ?? callModel;
  let content = "";
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await call(messages);
    if (!response) {
      // Fail closed: one line, the existing fallback, never silence and never a second message.
      return { reply: getFallbackReply(lang), toolCalls, appointmentId: null, cancelled: false, providerFailed: true, stripped: [] };
    }
    if (response.toolCalls.length === 0) {
      content = response.content;
      break;
    }
    messages.push({
      role: "assistant",
      content: response.content || null,
      tool_calls: response.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        type: "function" as const,
        function: { name: toolCall.name, arguments: toolCall.args },
      })),
    });
    for (const toolCall of response.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.args || "{}");
      } catch {
        args = {};
      }
      const result = runClinicTool(toolCall.name, args, ctx);
      toolCalls.push({ name: toolCall.name, args, result });
      messages.push({ role: "tool", tool_call_id: toolCall.id, content: JSON.stringify(result) });
    }
    content = response.content;
  }
  const booked = toolCalls.find(
    (toolCall) => toolCall.name === "book_appointment" && (toolCall.result as { ok?: boolean })?.ok === true,
  );
  const cancelledCall = toolCalls.some(
    (toolCall) => toolCall.name === "cancel_appointment" && (toolCall.result as { ok?: boolean })?.ok === true,
  );
  const guarded = enforceBackedFacts(content, toolCalls, lang);
  return {
    reply: guarded.reply,
    toolCalls,
    appointmentId: booked ? String((booked.result as { appointment_id?: string }).appointment_id ?? "") || null : null,
    cancelled: cancelledCall,
    providerFailed: false,
    stripped: guarded.stripped,
  };
}
