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
  /(?:تم\s+(?:حجز|تأكيد|تثبيت|عمل)\s*(?:الموعد|الحجز|حجزك|موعدك)?|حجزتلك|حجزت\s+لك|اتحجز|عملتلك\s+(?:الحجز|حجز|موعد)|حجزك\s+(?:جاهز|اتأكد|تم)|your\s+(?:booking|appointment)\s+(?:is|has been)?\s*(?:confirmed|booked|ready)|I(?:'ve| have)?\s+(?:booked|made)\s+(?:you\s+)?(?:a\s+)?(?:booking|appointment|reservation))/i;
const CANCEL_CLAIM =
  /(?:تم\s+إلغاء|اتلغى|لغيت\s+الحجز|إلغاء\s+الموعد|your\s+appointment\s+(?:is|has been)\s+cancelled|I(?:'ve| have)?\s+cancelled)/i;
const PRICE_MENTION = /(\d[\d,]*)\s*(?:جنيه|ج\.م|EGP|E£|LE|pounds?|USD)/gi;
const HOURS_WORDS = /(?:فاتحة|فاتحين|مقفولة|مقفول|مغلق|بنفتح|بنقفل|بيفتح|مواعيد العمل|ساعات العمل|opening hours|working hours|\bopen\b|\bclosed\b)/i;
const CLOSED_WORDS = /(?:مقفول|مقفولة|مغلق|مغلقة|إجازة|اجازة|closed|off)/i;
const ADDRESS_CLAIM = /(?:العيادة\s+في|العياده\s+في|عنواننا|مكاننا|the clinic is in|we are (?:in|at)|our address is)/i;
// «د.» and «دكتور» as a title, never a bare «د» inside a word.
const DOCTOR_MENTION = /(?<![\u0600-\u06FF])(?:د\.|دكتور|دكتورة|Dr\.?)\s*([\u0600-\u06FFA-Za-z][\u0600-\u06FFA-Za-z]{1,20})/g;

/** Arabic-Indic and Persian digits become ASCII, so ٦:٣٠ and 6:30 are the same fact. */
export function toAsciiDigits(text: string): string {
  return String(text ?? "")
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}

/** Letters unified and diacritics dropped, so «ستّة» and «سته» are the same word. */
function foldArabic(text: string): string {
  return toAsciiDigits(String(text ?? ""))
    .replace(/[\u064b-\u0652\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase();
}

const NUMBER_WORDS: Record<string, number> = {
  // hours and counts
  واحد: 1, اثنين: 2, اتنين: 2, ثلاثه: 3, تلاته: 3, اربعه: 4, خمسه: 5, سته: 6, سبعه: 7, ثمانيه: 8,
  تمانيه: 8, تسعه: 9, عشره: 10, حداشر: 11, احداشر: 11, اتناشر: 12, اثناشر: 12,
  // tens
  عشرين: 20, تلاتين: 30, ثلاثين: 30, اربعين: 40, خمسين: 50, ستين: 60, سبعين: 70, تمانين: 80,
  ثمانين: 80, تسعين: 90,
  // hundreds and thousands, the way a patient says a price
  ميه: 100, مية: 100, ميتين: 200, متين: 200, تلتميه: 300, تلاتميه: 300, ربعميه: 400, اربعميه: 400,
  خمسميه: 500, ستميه: 600, سبعميه: 700, تمنميه: 800, تسعميه: 900, الف: 1000, مليون: 1000000,
  // English words that appear in a mixed sentence
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100,
};

/**
 * Spelled-out numbers become digits before anything is compared (2026-12-18, verifier).
 *
 * The hole was not a missing shape, it was a missing notation: «ستة مساءً» and «أربعمية جنيه» are the
 * same facts as 6 and 400, and a guard that only reads digits cannot see them. This normalises the
 * notation once so every check downstream works on numbers.
 */
export function spellNumbers(text: string): string {
  let out = foldArabic(text);
  // A hundred with a unit after it: «مية وخمسين» is 150.
  out = out.replace(/\b(ميه|مية|ميتين|متين|تلتميه|تلاتميه|ربعميه|اربعميه|خمسميه|ستميه|سبعميه|تمنميه|تسعميه)\s+و\s*(عشرين|تلاتين|خمسين|ستين|سبعين|تمانين|تسعين|\d{1,2})\b/g,
    (whole, hundred, rest) => {
      const base = NUMBER_WORDS[hundred] ?? 0;
      const tail = NUMBER_WORDS[rest] ?? Number(rest) ?? 0;
      return String(base + tail);
    });
  out = out.replace(/(?<![\u0600-\u06FF])([A-Za-z\u0600-\u06FF]+)(?![\u0600-\u06FF])/g, (word) => {
    const direct = NUMBER_WORDS[word];
    if (direct !== undefined) return String(direct);
    // A price is said with a preposition stuck to it: «بأربعمية», «بمية». The ب is not part of the
    // number, and leaving it attached is how a word price stayed invisible (2026-12-18).
    if (/^ب./.test(word)) {
      const stripped = word.slice(1);
      const value = NUMBER_WORDS[stripped];
      if (value !== undefined) return String(value);
    }
    return word;
  });
  return out;
}

interface TimeMention {
  minutes: number;
  raw: string;
}

/**
 * Every time a reply states, as minutes since midnight.
 *
 * Handles 24-hour, 12-hour with an Arabic or English marker, Arabic-Indic digits, spelled-out
 * hours, ranges («من ١٢ لـ ٨», where a smaller end means the afternoon), and «ونص» for the half
 * hour. A bare number with no marker and no colon is not read as a time.
 */
export function timesInText(text: string): TimeMention[] {
  const normalised = spellNumbers(text);
  const found: TimeMention[] = [];
  const base = /(\d{1,2})(?:[:.](\d{2}))?/g;
  for (const match of normalised.matchAll(base)) {
    const hour = Number(match[1]);
    const minute = match[2] === undefined ? null : Number(match[2]);
    const tailStart = (match.index ?? 0) + match[0].length;
    const tail = normalised.slice(tailStart, tailStart + 16);
    const half = /^\s*(?:ونص|و\s*نص)/.test(tail);
    const afterHalf = half ? tail.replace(/^\s*(?:ونص|و\s*نص)/, "") : tail;
    const meridiem = /^\s*(مساءً?|مساء|بعد\s*الضهر|بعد\s*الظهر|pm|م(?=[\s.،,؟!]|$)|صباحاً?|صباح|am|ص(?=[\s.،,؟!]|$))/i.exec(afterHalf)?.[1] ?? "";
    if (minute === null && !half && !meridiem) continue; // «عندنا 3 دكاترة» is not a time
    if (hour > 23) continue;
    let total = hour * 60 + (minute ?? 0) + (half ? 30 : 0);
    const bare = meridiem.toLowerCase().replace(/\s+/g, "");
    const isPm = /^(?:مساء|pm|بعدالضهر|بعدالظهر|م)$/.test(bare);
    const isAm = /^(?:صباح|am|ص)$/.test(bare);
    if (isPm && hour < 12) total += 12 * 60;
    if (isAm && hour === 12) total -= 12 * 60;
    if (total < 0 || total >= 24 * 60) continue;
    found.push({ minutes: total, raw: (match[0] + (half ? " ونص" : "") + (meridiem ? ` ${meridiem}` : "")).trim() });
  }
  // A range whose end is smaller than its start means the afternoon: «من ١٢ لـ ٨» is 12:00-20:00.
  const range = /(\d{1,2})(?::(\d{2}))?\s*(?:لـ|ل|الى|إلى|to|-)\s*(\d{1,2})(?::(\d{2}))?/i.exec(normalised);
  if (range) {
    const from = Number(range[1]) * 60 + Number(range[2] ?? 0);
    let to = Number(range[3]) * 60 + Number(range[4] ?? 0);
    if (to < from && to < 12 * 60) to += 12 * 60;
    if (!found.some((entry) => entry.minutes === to)) found.push({ minutes: to, raw: `${range[3]} in a range` });
  }
  return found;
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

const DAY_KEYS: Record<string, { key: string; label: string }> = {
  الاحد: { key: "sun", label: "الأحد" },
  الاثنين: { key: "mon", label: "الاثنين" },
  الاتنين: { key: "mon", label: "الاثنين" },
  الثلاثاء: { key: "tue", label: "الثلاثاء" },
  التلاتاء: { key: "tue", label: "الثلاثاء" },
  الاربعاء: { key: "wed", label: "الأربعاء" },
  الخميس: { key: "thu", label: "الخميس" },
  الجمعه: { key: "fri", label: "الجمعة" },
  السبت: { key: "sat", label: "السبت" },
  sunday: { key: "sun", label: "الأحد" },
  monday: { key: "mon", label: "الاثنين" },
  tuesday: { key: "tue", label: "الثلاثاء" },
  wednesday: { key: "wed", label: "الأربعاء" },
  thursday: { key: "thu", label: "الخميس" },
  friday: { key: "fri", label: "الجمعة" },
  saturday: { key: "sat", label: "السبت" },
};

/** A day name in the reply, when it is talking about being open or closed. */
function daysNamed(text: string): Array<{ key: string; label: string }> {
  const folded = foldArabic(text);
  const out: Array<{ key: string; label: string }> = [];
  for (const [word, info] of Object.entries(DAY_KEYS)) {
    if (new RegExp(`(?:^|[^\\u0600-\\u06FFA-Za-z])${word}(?:[^\\u0600-\\u06FFA-Za-z]|$)`, "i").test(folded)) out.push(info);
  }
  return out;
}

/**
 * Nothing goes out that the clinic record or this turn's tool results do not carry.
 *
 * The clinic block is a source of truth too (2026-12-18, parent): a price the clinic recorded, a
 * doctor it has, the hours it opens and closes, the address it gave. Being told a fact and then
 * punished for repeating it was the worst of both designs.
 *
 * The guard is a net, not the defence: when anything in a reply is unsupported the whole reply is
 * replaced with an honest line. Cutting one sentence out can leave «ينفع.» behind with the time
 * gone, which reads worse than admitting we are not sure.
 */
export function enforceBackedFacts(
  reply: string,
  toolCalls: ToolCallRecord[],
  lang: "ar" | "en",
  clinic?: {
    services?: Array<{ name: string; price: string }>;
    doctors?: Array<{ name: string }>;
    hours?: Record<string, string | string[]>;
    address?: string;
  },
): { reply: string; stripped: string[]; replaced: boolean } {
  const allowedTimes = new Set<string>();
  const allowedPrices = new Set<string>();
  for (const call of toolCalls) {
    const collected = { times: new Set<string>(), prices: new Set<string>() };
    collectAllowed(call.result, collected);
    collected.times.forEach((time) => allowedTimes.add(time));
    collected.prices.forEach((price) => allowedPrices.add(price));
  }
  const hoursBoundaries = new Set<string>();
  if (clinic) {
    for (const value of Object.values(clinic.hours ?? {})) {
      const intervals = Array.isArray(value) ? value : [value];
      for (const interval of intervals) {
        for (const part of String(interval).split("-")) {
          const time = timesInText(part);
          if (time.length) hoursBoundaries.add(hhmm(time[0].minutes));
        }
      }
    }
    for (const service of clinic.services ?? []) {
      if (service.price && service.price !== "not_recorded") allowedPrices.add(service.price);
    }
  }
  const booked = toolCalls.some(
    (call) => call.name === "book_appointment" && (call.result as { ok?: boolean; appointment_id?: string })?.ok === true &&
      Boolean((call.result as { appointment_id?: string }).appointment_id),
  );
  const cancelled = toolCalls.some(
    (call) => call.name === "cancel_appointment" && (call.result as { ok?: boolean })?.ok === true,
  );
  const normalised = spellNumbers(reply);
  const stripped: string[] = [];
  const statesHours = HOURS_WORDS.test(reply);
  for (const mention of timesInText(reply)) {
    const key = hhmm(mention.minutes);
    if (allowedTimes.has(key)) continue;
    if (statesHours && hoursBoundaries.has(key)) continue;
    stripped.push(`time:${mention.raw}`);
  }
  for (const match of normalised.matchAll(PRICE_MENTION)) {
    const price = match[1].replace(/,/g, "");
    if (!allowedPrices.has(price)) stripped.push(`price:${price}`);
  }
  if (BOOKING_CLAIM.test(normalised) && !booked) stripped.push("booking_claim");
  if (CANCEL_CLAIM.test(normalised) && !cancelled) stripped.push("cancel_claim");
  const known = (clinic?.doctors ?? []).map((doctor) => doctor.name.replace(/\s+/g, " ").trim());
  if (known.length) {
    const knownWords = known.map((name) =>
      name.replace(/^(?:د\.?|دكتور|دكتورة|Dr\.?)\s*/i, "").replace(/\s+/g, " ").trim().split(" ")[0],
    );
    for (const match of toAsciiDigits(reply).matchAll(DOCTOR_MENTION)) {
      const bare = match[1].replace(/\s+/g, " ").trim();
      const matchesKnown = knownWords.some((word) => word && (word === bare || word.startsWith(bare) || bare.startsWith(word)));
      if (!matchesKnown) stripped.push(`doctor:${match[0].trim()}`);
    }
  }
  // A day the reply says the clinic is closed on must actually be closed (2026-12-18, parent):
  // «العيادة مقفولة يوم الجمعة» about a clinic that opens Friday is a clinic fact with a day in it.
  if (clinic?.hours && CLOSED_WORDS.test(reply)) {
    for (const day of daysNamed(reply)) {
      const value = clinic.hours[day.label] ?? clinic.hours[day.key];
      const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
      const open = intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
      if (open) stripped.push(`closed_day:${day.key}`);
    }
  }
  // An address in the reply must be the clinic's own address.
  if (clinic?.address && clinic.address !== "not_recorded" && ADDRESS_CLAIM.test(foldArabic(reply))) {
    const needle = foldArabic(clinic.address).split(/[\s,،]+/).filter((word) => word.length > 2)[0] ?? "";
    if (needle && !foldArabic(reply).includes(needle)) stripped.push("address_claim");
  }
  if (!stripped.length) return { reply, stripped: [], replaced: false };
  const safe = lang === "ar"
    ? "معلش، مش عايز أقول حاجة مش متأكد منها. تحب أراجعلك المواعيد المتاحة؟"
    : "Sorry, I don't want to tell you something I'm not sure of. Shall I check the available times for you?";
  return { reply: safe, stripped, replaced: true };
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
  const guarded = enforceBackedFacts(content, toolCalls, lang, facts.clinic);
  return {
    reply: guarded.reply,
    toolCalls,
    appointmentId: booked ? String((booked.result as { appointment_id?: string }).appointment_id ?? "") || null : null,
    cancelled: cancelledCall,
    providerFailed: false,
    stripped: guarded.stripped,
  };
}
