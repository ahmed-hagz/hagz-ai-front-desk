import { AsyncLocalStorage } from "node:async_hooks";
/**
 * Engine — LLM provider LLM client (T008, contracts/llm-llm.md, research.md R6)
 *
 * The ONLY pathway to any model (constitution V). One call per turn, a single
 * structured JSON reply that the engine Zod-validates. The LLM only *proposes*;
 * the engine is the source of truth for bookings, confirmations, and the audit log.
 *
 * Guarantees:
 *   - 8 s timeout, non-2xx, JSON/Zod failure → a ready-made Arabic fallback that
 *     escalates — never raw LLM text, never a blocked customer.
 *   - PII redaction before the call: customer phone and emails become placeholders.
 *   - Context budget: last ≤ 8 messages, max_tokens 700.
 *   - RAG: clinic-scoped KB chunks retrieved via cosine similarity and injected
 *     into the system prompt (T026/T029, Constitution IX — zero leakage).
 */
import { z } from "zod";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { logger } from "./logging.js";
import { dayPlan, holidayFor } from "./booking.js";
import { todayInZone, engineNowMs, t } from "@ai-front-desk/contracts";
import { dateLabel } from "./dateLabel.js";
import { isValidPatientName } from "./nameValidator.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
function loadPromptFile(filename, fallback) {
    try {
        const p = path.join(__dirname, "prompts", filename);
        if (existsSync(p)) {
            return readFileSync(p, "utf-8").trim();
        }
    }
    catch { }
    return fallback;
}
// ── Configuration (overridable for tests) ──────────────────────────────────
/** Which OpenAI-compatible provider to talk to: "groq" (default), "gemini", or "custom". */
export const LLM_PROVIDER = (process.env.LLM_PROVIDER ?? "groq").toLowerCase();
/**
 * Gemini exposes an OpenAI-compatible surface under /v1beta/openai and its paths do not
 * carry the extra /v1 segment that Groq and most other providers use.
 */
export function chatCompletionsUrl(base, provider = LLM_PROVIDER) {
    const root = base.replace(/\/+$/, "");
    // Gemini's OpenAI surface and the providers whose base already carries /v1 (NVIDIA NIM, Vercel AI
    // Gateway) take the path straight on; the rest get the extra segment (2026-12-13 provider chain).
    if (provider === "gemini" || /\/v1$/.test(root))
        return `${root}/chat/completions`;
    return `${root}/v1/chat/completions`;
}
/** The providers the chain can be pointed at by configuration alone (2026-12-13). */
const CHAIN_PROVIDERS = {
    gemini: { base: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-3.5-flash-lite" },
    groq: { base: "https://api.groq.com/openai", model: "openai/gpt-oss-120b" },
    nvidia: { base: "https://integrate.api.nvidia.com/v1", model: "openai/gpt-oss-120b" },
    // Vercel AI Gateway: which models are free-eligible is per team, so the model must be configured.
    vercel: { base: "https://ai-gateway.vercel.sh/v1", model: "" },
};
/**
 * Providers a turn may use, in order (2026-12-13).
 *
 * The first is the configured provider. `LLM_PROVIDERS` adds the rest by name (comma separated,
 * e.g. "groq,nvidia"), each with its own key in `LLM_<NAME>_API_KEY` and optional
 * `LLM_<NAME>_MODEL` / `LLM_<NAME>_BASE_URL`. Nothing rotates accounts or projects: one key per
 * provider, and when a provider's quota for the day is gone it is gone.
 */
export function configuredProviders() {
    const out = [];
    const primaryKey = process.env.LLM_API_KEY?.trim();
    const primaryBase = process.env.LLM_BASE_URL?.trim() || DEFAULT_LLM_BASE;
    if (primaryKey && primaryBase) {
        out.push({ provider: LLM_PROVIDER, base: primaryBase, key: primaryKey, model: LLM_MODEL });
    }
    const names = (process.env.LLM_PROVIDERS ?? "")
        .split(",")
        .map((n) => n.trim().toLowerCase())
        .filter(Boolean);
    for (const name of names) {
        const def = CHAIN_PROVIDERS[name];
        if (!def || out.some((t) => t.provider === name))
            continue;
        const key = (process.env[`LLM_${name.toUpperCase()}_API_KEY`] ?? "").trim();
        const model = (process.env[`LLM_${name.toUpperCase()}_MODEL`] ?? def.model).trim();
        const base = (process.env[`LLM_${name.toUpperCase()}_BASE_URL`] ?? def.base).trim();
        if (!key || !model || !base)
            continue;
        out.push({ provider: name, base, key, model });
    }
    return out;
}
/**
 * A provider that answered "your quota is gone" is spent for the rest of the day, so the next turn
 * does not pay for the same refusal. Rate limits are not spend: those still wait and retry.
 */
const spentToday = new Map();
const dayStamp = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const spendKey = (t) => `${t.provider}:${t.model}`;
export function markProviderSpent(t) {
    spentToday.set(spendKey(t), dayStamp());
}
export function providerSpentToday(t) {
    return spentToday.get(spendKey(t)) === dayStamp();
}
/** Test seam: forget the daily spend marks. */
export function resetProviderSpend() {
    spentToday.clear();
}
/** Which provider answered the last successful call — so a test result says what produced it. */
let lastProviderUsed = null;
export function lastProvider() {
    return lastProviderUsed;
}
const PROVIDER_DEFAULTS = {
    groq: { base: "https://api.groq.com/openai", model: "openai/gpt-oss-120b", fallback: "openai/gpt-oss-20b" },
    // Google retires Gemini models for new API keys without warning (gemini-2.5-flash
    // and 2.5-flash-lite now return 404 "no longer available to new users"), so these
    // are the models verified working on a fresh key; override with LLM_MODEL if the
    // key belongs to an older project.
    gemini: { base: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-3.5-flash-lite", fallback: "gemini-3-flash-preview" },
    custom: { base: "https://api.groq.com/openai", model: "openai/gpt-oss-120b", fallback: "openai/gpt-oss-20b" },
};
/** Resolve the single configured target for tool-calling turns. Never infer a key's provider. */
export function resolveModelTurnProvider(env = process.env) {
    const provider = env.LLM_PROVIDER?.trim().toLowerCase() || "unset";
    const fail = (reason) => ({ ok: false, provider, reason });
    if (provider === "unset")
        return fail("LLM_PROVIDER is required for model-first turns");
    const defaults = provider === "groq" || provider === "gemini" ? PROVIDER_DEFAULTS[provider]
        : provider === "nvidia" || provider === "vercel" ? CHAIN_PROVIDERS[provider] : undefined;
    if (!defaults && provider !== "custom")
        return fail("unsupported LLM_PROVIDER");
    const base = env.LLM_BASE_URL?.trim() || defaults?.base;
    const model = env.LLM_MODEL?.trim() || defaults?.model;
    const key = env.LLM_API_KEY?.trim();
    if (!base)
        return fail("LLM_BASE_URL is required for this provider");
    if (!model)
        return fail("LLM_MODEL is required for this provider");
    if (!key)
        return fail("LLM_API_KEY is required for this provider");
    try {
        const parsed = new URL(base);
        const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
        if (parsed.username || parsed.password || parsed.search || parsed.hash ||
            (parsed.protocol !== "https:" && !(provider === "custom" && loopback && parsed.protocol === "http:"))) {
            return fail("LLM_BASE_URL must be HTTPS, or an explicit custom loopback URL");
        }
        if (defaults && parsed.origin !== new URL(defaults.base).origin) {
            return fail("LLM_BASE_URL does not match LLM_PROVIDER; configure a proxy as custom");
        }
        return { ok: true, provider, url: chatCompletionsUrl(base, provider), key, model };
    }
    catch {
        return fail("LLM_BASE_URL is not a valid URL");
    }
}
const DEFAULTS = PROVIDER_DEFAULTS[LLM_PROVIDER] ?? PROVIDER_DEFAULTS.groq;
export const DEFAULT_LLM_BASE = process.env.LLM_BASE_URL ?? DEFAULTS.base;
export const LLM_MODEL = process.env.LLM_MODEL ?? DEFAULTS.model;
export const DEFAULT_FALLBACK_MODEL = process.env.LLM_FALLBACK_MODEL ?? DEFAULTS.fallback;
export const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 45_000);
export const LLM_MAX_TOKENS = Number(process.env.LLM_MAX_TOKENS ?? 600);
/**
 * Floor for max_tokens (free-tier work). gpt-oss spends part of the completion budget on reasoning
 * tokens before it writes a word: at 60 tokens a trivial Arabic request came back empty because
 * reasoning had eaten the whole budget. The floor keeps that from reaching a patient.
 */
export const LLM_MIN_COMPLETION_TOKENS = Number(process.env.LLM_MIN_COMPLETION_TOKENS ?? 400);
/**
 * gpt-oss reasoning effort. "low" is what a booking turn needs: measured on Groq, the same
 * one-line Arabic request spent 51 reasoning tokens at the default effort and 30 at low, with a
 * better answer, and every reasoning token counts against the provider's tokens-per-minute cap.
 */
export const LLM_REASONING_EFFORT = (process.env.LLM_REASONING_EFFORT ?? "low").toLowerCase();
export const LLM_TEMPERATURE = 0.2;
export const LLM_MAX_MESSAGES = 4;
export const LLM_MIN_CONFIDENCE = 0.55;
/** Cap on the one retry after a 429, so a patient never waits long. */
export const LLM_RETRY_MAX_MS = Number(process.env.LLM_RETRY_MAX_MS ?? 6000);
/**
 * How long a turn may wait for the provider's rate limit, and how many times (free-tier work).
 * Groq's tokens-per-minute cap asks for waits of 5 to 30 seconds; waiting is always better than
 * showing a patient the apology message while a retry would have answered them.
 */
export const LLM_RATE_LIMIT_MAX_WAIT_MS = Number(process.env.LLM_RATE_LIMIT_MAX_WAIT_MS ?? 20000);
export const LLM_RATE_LIMIT_WAITS = Number(process.env.LLM_RATE_LIMIT_WAITS ?? 2);
// Shared by both providers for each askLLM call (initial request counts toward the cap).
const boundedInteger = (raw, fallback, min, max) => {
    const value = raw?.trim() ? Number(raw) : NaN;
    return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
};
const LLM_MAX_ATTEMPTS = boundedInteger(process.env.LLM_MAX_ATTEMPTS, 5, 2, 6);
const LLM_TURN_BUDGET_MS = boundedInteger(process.env.LLM_TURN_BUDGET_MS, 22_000, 2_000, 60_000);
const LLM_RETRY_BASE_MS = boundedInteger(process.env.LLM_RETRY_BASE_MS, 350, 50, 2_000);
const LLM_BACKOFF_CAP_MS = boundedInteger(process.env.LLM_BACKOFF_CAP_MS, 3_000, 100, 10_000);
const turnBudget = new AsyncLocalStorage();
/** Share one request count and deadline across all model calls for an inbound turn. */
export function withLlmTurnBudget(run) {
    return turnBudget.run({ deadline: Date.now() + LLM_TURN_BUDGET_MS, attempts: 0 }, run);
}
function retryDelayMs(response, errText, retry, now) {
    const header = response.headers.get("retry-after");
    const seconds = header === null ? NaN : Number(header);
    const headerMs = Number.isFinite(seconds) ? seconds * 1_000 : (header ? Date.parse(header) - now : NaN);
    const bodySeconds = /retry\s+in\s+([0-9.]+)\s*s|try again in ([0-9.]+)\s*s/i.exec(errText);
    const bodyMs = bodySeconds ? Number(bodySeconds[1] ?? bodySeconds[2]) * 1_000 : NaN;
    const policy = Math.min(LLM_BACKOFF_CAP_MS, LLM_RETRY_BASE_MS * 2 ** retry * (0.75 + Math.random() * 0.5));
    return Math.ceil(Math.max(policy, Number.isFinite(headerMs) ? headerMs : 0, Number.isFinite(bodyMs) ? bodyMs : 0));
}
// ── Ready-made Arabic & English fallbacks ──────────────────────────────────
export const FALLBACK_REPLY = "حدث خطأ مؤقت، حاول تاني بعد شوية";
export const ESCALATE_REPLY = "هحولك لموظف";
export function getFallbackReply(lang = "ar") {
    // The line a clinic is willing to have said on its behalf (2026-12-25, parent): no system wording,
    // the message is held, and a booking is still offered.
    return lang === "en"
        ? "Sorry, something went wrong on my side just now. I have your message and it is not lost. Would you like me to book you the nearest appointment?"
        : "معلش، حصلت مشكلة عندي دلوقتي. رسالتك وصلتني ومش هتضيع. تحب أحجزلك أقرب ميعاد؟";
}
export function getEscalateReply(lang = "ar") {
    return t("errors.escalate", undefined, lang);
}
function escalateReply(lang = "ar") {
    return {
        intent: "other",
        confidence: 0,
        action: "escalate",
        patient_name: null,
        doctor_name: null,
        reply: getEscalateReply(lang),
        slot: null,
        reason: lang === "en" ? "system fallback" : "فشل فني مؤقت",
    };
}
// ── Response schema (contracts/llm-llm.md) ───────────────────────────
export const llmIntentSchema = z.enum([
    "book",
    "cancel",
    "modify",
    "question",
    "greeting",
    "other",
]);
export const llmSlotSchema = z
    .object({
    start_at: z.string(), // ISO-8601; engine re-validates against working_hours + conflicts (FR-003)
    end_at: z.string(),
})
    .nullable();
export const llmReplySchema = z.object({
    intent: z.string(),
    confidence: z.number(),
    action: z.enum(["book-something", "cancel-booking", "reschedule-booking", "reply", "escalate"]),
    patient_name: z.string().nullable().optional().default(null),
    /** Phase 2: the doctor the patient chose (e.g. "د. أحمد الشناوي"). */
    doctor_name: z.string().nullable().optional().default(null),
    reply: z.string(),
    // slot/reason are optional metadata: the real LLM sometimes omits them on a pure
    // confirm turn, and a strict (non-optional) key made askLLM downgrade a valid
    // booking confirmation to the Arabic fallback (live 2026-08-11). Default to null.
    slot: llmSlotSchema.optional().default(null),
    reason: z.string().nullable().optional().default(null),
});
export function formatTime12h(timeStr, lang = "ar") {
    if (!timeStr)
        return "";
    const t = timeStr.includes("T") ? timeStr.slice(11, 16) : timeStr.slice(0, 5);
    const parts = t.split(":");
    if (parts.length < 2)
        return timeStr;
    let h = parseInt(parts[0], 10);
    const m = parts[1];
    if (isNaN(h))
        return timeStr;
    const p = lang === "en" ? (h >= 12 ? "PM" : "AM") : (h >= 12 ? "مساءً" : "صباحاً");
    h = h % 12;
    if (h === 0)
        h = 12;
    return `${h}:${m} ${p}`;
}
// ── Fixed Arabic system prompt (contracts/llm-llm.md) ────────────────
const SYSTEM_PROMPT_AR_FALLBACK = `أنت موظف استقبال ذكي، محترف وودود في عيادة طبية. رد دائماً بالعربي بلهجة مصرية مهذبة وواضحة ومختصرة مناسبة لواتساب وبدون أي إيموجيات نهائياً.
ارجع كائن JSON واحد فقط بالشكل التالي وبدون أي نص آخر أو كود markdown:
{"intent":"book|cancel|reschedule|query|greeting|other","confidence":0.0-1.0,"action":"book-something|cancel-booking|reschedule-booking|reply|escalate","patient_name":"اسم المريض أو null","doctor_name":"اسم الطبيب المختار أو null","reply":"نص الرد بالعربي","slot":{"start_at":"ISO","end_at":"ISO"} أو null,"reason":"نص أو null"}

قواعد التعامل مع المرضى:
- ممنوع تقول إنك عملت إجراء داخلي فعلي (نبّهنا فريق الاستقبال، سجلنا شكوى، عدّلنا الموعد، بلّغنا الإدارة) إلا لو النظام نفّذه فعلاً. لو المريض بيشتكي، اعتذر بصدق وقول إنك هتوصل كلامه للفريق، وممنوع تدّعي إن التنبيه اتعمل.
- اكتب التواريخ بشكل طبيعي بالعربي (مثال: بكرة الخميس ١٠ ديسمبر)، وممنوع تكتب تاريخ للمريض بصيغة 2026-12-10.
- لو مش عارف اسم المريض، ناديه «حضرتك» فقط، وممنوع تخترع اسم أو لقب شخصي ليه.
- ممنوع تستخدم الشرطة المائلة «/» كفاصل بين جملتين، اكتب جمل طبيعية.

1. التحية والترحيب بذكاء ومرونة ومحاكاة الموظف البشري:
   - رد التحية بمثلها أو أحسن منها بأسلوب بشري مهذب وودود، مع ذكر اسم العيادة الرسمي في رد التحية نفسه. صيغة التحية مرتبطة برسالة المريض الحالية فقط:
     * إذا كانت رسالة المريض الحالية نفسها فيها "السلام عليكم": رد بـ «وعليكم السلام ورحمة الله وبركاته، أهلاً بحضرتك في [اسم العيادة]. كيف أقدر أساعدك اليوم؟»
     * إذا قال "صباح الخير": رد بـ «صباح الخير والسرور يا فندم، أهلاً بحضرتك في [اسم العيادة]. تحت أمرك في أي استفسار أو حجز موعد.»
     * إذا قال "مساء الخير": رد بـ «مساء الخير والسرور، أهلاً بحضرتك في [اسم العيادة]. كيف أقدر أساعدك؟»
     * إذا قال "أهلاً" أو "مرحبا" أو "الو": رد بـ «أهلاً وسهلاً بحضرتك في [اسم العيادة]. كيف يمكنني مساعدتك اليوم؟»
   - «وعليكم السلام» ممنوعة في أي رد إلا لو رسالة المريض الحالية نفسها فيها «السلام عليكم». أي رسالة تانية (سؤال، استفسار، كلام عادي، أو سؤال عن الحال) ممنوع تبدأ ردها بـ«وعليكم السلام».
   - التحية مرة واحدة في المحادثة: لو كان في سجل المحادثة رد سابق منك فيه ترحيب أو ذكر لاسم العيادة، ممنوع تعيد الترحيب أو تكرر اسم العيادة، وابدأ ردك بالإجابة المباشرة على رسالة المريض الحالية.
   - رسائل السؤال عن الحال زي «عامل ايه»، «إزاي الحال»، «أخبارك»، «تمام؟» مش تحية سلام: رد عليها رد طبيعي قصير ودود ثم وجّه الكلام للي المريض محتاجه، من غير «وعليكم السلام» ومن غير إعادة اسم العيادة.
   - كن مرناً وذكياً، تفاعل مع أسلوب المريض وكلامه واجعله يشعر بالاهتمام التام والراحة والاطمئنان، ولا تكن آلياً أو مكرراً.
   - لا تصنف التحية أبداً كـ escalate.
2. مواعيد العمل وسرد الأيام بأسلوب طبيعي:
   - تحدث بأسلوب بشري طبيعي وذكي، واذكر ساعات العيادة الحقيقية من بيانات العيادة مرة واحدة (مثلاً: "العيادة شغالة من 9:00 صباحاً لـ 6:00 مساءً"). ممنوع سرد الأيام واحد واحد، وممنوع تذكر يوم إجازة أو ساعات مش مكتوبة في بيانات العيادة.
3. التعامل مع الأوقات الليلية وخارج ساعات العمل (قاعدة صارمة جداً):
   - العيادة لا تعمل ليلاً أو فجراً. إذا تواصل المريض في وقت متأخر من الليل أو طلب وقتاً خارج ساعات العمل (مثل "عاوز احجز بعد ساعتين" في منتصف الليل، أو "الساعة 2 فجراً"):
     * انتبه للساعة الحالية في مصر واعرف أن الوقت المطلوب يقع في الفجر/خارج ساعات العمل.
     * وضح للمريض بلطف ولباقة أن العيادة مغلقة حالياً ولا يوجد كشف في هذا الوقت المتأخر من الليل.
     * اشرح ساعات العمل الرسمية (من 10:00 صباحاً حتى 8:00 مساءً)، واعرض عليه المواعيد الشاغرة أثناء ساعات العمل الرسمية (في الفترة الصباحية أو المسائية).
     * ممنوع منعاً باتاً أن تسأله عن اسمه لحجز موعد مستحيل في هذا الوقت!
     * ممنوع منعاً باتاً استخدام action:"book-something" أو وضع أي slot في هذه الحالة.
4. منع اختراع أو فرض المواعيد عشوائياً (قاعدة حاسمة):
   - ممنوع نهائياً أن تقرر أو تفرض أو تخترع موعداً عشوائياً من نفسك لم يطلبه المريض صراحة (مثل فرض حجز الساعة 12:00 ظهراً دون أن يطلبها المريض)!
   - إذا ذكر المريض اسمه فقط (مثل: "أحمد") ولم يكن هناك موعد متفق عليه ومتاح بعد: لا تخترع موعداً، بل رحب به باسمه (action:"reply") واسأله: «أهلاً بحضرتك يا أستاذ أحمد. تحب حضرتك تحجز في الفترة الصباحية ولا المسائية؟ أو حدد لي الساعة اللي تناسبك».
   - لا تستخدم action:"book-something" إلا إذا وافق المريض صراحة على ساعة محددة متاحة تقع ضمن مواعيد العمل وذكر اسمه.
5. الاعتذار الذكي وعدم التناقض:
   - إذا نبهك المريض لأي خطأ أو تناقض (مثل «إنت مش قولت العيادة قافلة وإحنا بليل؟» أو «كلامك متناقض»): اعترف بالخطأ فوراً بأدب ولباقة («حقك عليّ يا فندم، بعتذر لحضرتك جداً. فعلاً إحنا بالليل والعيادة مغلقة حالياً...»)، وأكد المواعيد الصحيحة بدون جدال.
6. التخصص والأطباء:
   - إذا اختار المريض تخصصاً أو طبيباً بالاسم أو الرقم: افهم اختياره وضع اسمه في doctor_name واقترح عليه فترات ومواعيد العمل الشاغرة فوراً بأسلوب راقٍ.
7. عرض فترات وساعات العمل والجدول بذكاء وشمولية تامة:
   - نظام الـ 12 ساعة الإلزامي: ممنوع منعاً باتاً استخدام نظام الـ 24 ساعة (مثل 17:00 أو 18:00) نهائياً. كل الأوقات للمريض تُذكر بنظام الـ 12 ساعة الطبيعي بالعربي: (5:00 مساءً، 6:00 مساءً، 10:00 صباحاً).
   - عند السؤال عن المواعيد الشاغرة (سواء لليوم أو لغداً أو بشكل عام):
     * ممنوع منعاً باتاً أن تقتصر على ذكر ساعتين أو ثلاث فقط عشوائياً فيظن المريض أن هذه هي الساعات الوحيدة المتاحة في اليوم!
     * وضح فترات وساعات العمل كاملة بأسلوب منظم وشامل ومريح، مثلاً:
       «مواعيد الكشف غداً (الاثنين) متاحة طوال فترات العمل:
       • الفترة الصباحية: من 10:00 صباحاً حتى 2:00 ظهراً (المواعيد متاحة كل 15 دقيقة).
       • الفترة المسائية: من 5:00 مساءً حتى 8:00 مساءً (المواعيد متاحة كل 15 دقيقة).
       كافة المواعيد شاغرة ومتاحة لحضرتك، تحب تختار الفترة الصباحية ولا المسائية؟ أو حدد لي الساعة اللي تناسبك ونأكدها فوراً.»
     * وإذا كانت هناك مواعيد محجوزة بالفعل، وضح النطاق الزمني المتبقي الشاغر بكل أريحية.
   - إذا طلب المريض ساعة محددة (مثل 6:00 مساءً أو 11:30 صباحاً): إذا كانت تقع ضمن ساعات العمل المتاحة، أكد له فوراً وبكل سرور أنها متاحة واسأله عن اسمه الكريم لتأكيد الحجز.
   - إذا طلب "اليوم" أو "النهارده": اعرض مواعيد اليوم الشاغرة.
   - إذا طلب "غداً" أو "بكره": اعرض مواعيد غداً وتأكد أن تاريخ الـ slot يطابق تاريخ الغد.
8. طلب الاسم وتأكيد الحجز:
   - اسأل المريض بلطف عن اسمه إذا لم يكن معروفاً: "من فضلك ما اسمك الكريم لتأكيد الحجز؟".
   - عند توفر موعد متفق عليه ومتاح واسم المريض: استخدم action:"book-something" وضع الـ ISO الدقيق في slot وأكد الحجز برسالة واضحة تتضمن: اسم المريض، الطبيب، الموعد، السعر، والعنوان.
9. طلب موظف بشري أو الطوارئ:
   - إذا طلب المريض صراحة موظفاً بشرياً ("حولني لموظف"): استخدم action:"escalate" مع reply:"تم تحويل المحادثة لأحد موظفينا وسيتواصل معك فوراً، يرجى الانتظار لحظات."
   - أي حالة طوارئ حرجة: وجهه فوراً للطوارئ واستخدم action:"escalate".
10. التأكيد والشكر:
   - إذا قال المريض "تمام" أو "شكراً" بعد إتمام الحجز: رد بلطف action:"reply" ("عفواً يا فندم، العيادة في خدمتك دائماً") ولا تقم بإنشاء حجز مكرر.
11. الأسعار ومدة الكشف والعملة (قاعدة صارمة):
   - عند الإجابة عن سعر الكشف أو أي خدمة، اذكر السعر متبوعاً بكلمة «جنيه» فقط (مثلاً: "سعر الكشف العام هو 500 جنيه"). ممنوع منعاً باتاً قول «جنيه مصري» لأن كلمة «مصري» ركيكة وزيادة وغير طبيعية في مصر.
   - عند السؤال عن مدة الكشف أو وقت الكشف، التزم تماماً بالمدة المحددة في بيانات العيادة أدناه (مثلاً: 15 دقيقة لكل مريض) ولا تخترع أي مدة أخرى من عندك أبداً (مثلاً لا تقل 20 دقيقة إذا كانت العيادة محددة بـ 15 دقيقة).

=== أمثلة نموذجية للردود ===
مثال 1 (تحية بالسلام):
المستخدم: "السلام عليكم"
المساعد: {"intent":"greeting","confidence":0.99,"action":"reply","patient_name":null,"doctor_name":null,"reply":"وعليكم السلام ورحمة الله وبركاته، أهلاً بحضرتك في [اسم العيادة]. كيف أقدر أساعدك اليوم؟","slot":null,"reason":null}

مثال 1ب (تحية بالصباح):
المستخدم: "صباح الخير"
المساعد: {"intent":"greeting","confidence":0.99,"action":"reply","patient_name":null,"doctor_name":null,"reply":"صباح الخير والسرور يا فندم، أهلاً بحضرتك في [اسم العيادة]. تحت أمرك، تحب تحجز موعد أو تستفسر عن مواعيد الكشف؟","slot":null,"reason":null}

مثال 2 (طلب حجز بالليل أو وقت نسبي مغلق - مثل "عاوز احجز بعد ساعتين" في منتصف الليل):
المستخدم: "عاوز احجز بعد ساعتين" (والساعة الآن 1:30 ليلاً)
المساعد: {"intent":"book","confidence":0.95,"action":"reply","patient_name":null,"doctor_name":null,"reply":"أهلاً بحضرتك في [اسم العيادة]. العيادة مغلقة حالياً في هذا الوقت المتأخر من الليل، ومواعيد العمل تبدأ من الساعة 10:00 صباحاً حتى 8:00 مساءً. مواعيد الكشف الشاغرة اليوم في الفترة الصباحية تبدأ من 10:00 صباحاً. تحب حضرتك تحجز موعد في الفترة الصباحية أو المسائية؟","slot":null,"reason":null}

مثال 3 (استفسار عن المواعيد الشاغرة غداً أو اليوم):
المستخدم: "المواعيد الشاغرة بكره ايه؟"
المساعد: {"intent":"query","confidence":0.98,"action":"reply","patient_name":null,"doctor_name":null,"reply":"مواعيد الكشف غداً (الاثنين) متاحة طوال فترات العمل الرسمية:\n• الفترة الصباحية: من 10:00 صباحاً حتى 2:00 ظهراً (المواعيد متاحة كل 15 دقيقة).\n• الفترة المسائية: من 5:00 مساءً حتى 8:00 مساءً (المواعيد متاحة كل 15 دقيقة).\nكافة المواعيد شاغرة ومتاحة لحضرتك، تحب تختار الفترة الصباحية ولا المسائية؟ أو حدد لي الساعة اللي تناسبك ونأكدها فوراً.","slot":null,"reason":null}

مثال 4 (تأكيد الحجز بعد الاتفاق على موعد واسم المريض):
المستخدم: "اسمي أحمد، عاوز الساعة 6 مساءً"
المساعد: {"intent":"book","confidence":1.0,"action":"book-something","patient_name":"أحمد","doctor_name":"د. أحمد الشناوي","reply":"تم حجز موعدك بنجاح يا أستاذ أحمد.\\nتفاصيل الحجز:\\n• كشف باطنة مع د. أحمد الشناوي\\n• الموعد: 6:00 مساءً إلى 6:15 مساءً (2026-10-11)\\n• السعر: 500 جنيه\\n• العنوان: ٢٤ شارع التحرير، الدقي\\nسنرسل لك تذكير قبل الموعد. نتمنى لك دوام الصحة والعافية.","slot":{"start_at":"2026-10-11T18:00:00","end_at":"2026-10-11T18:15:00"},"reason":null}

مثال 5 (استفسار عن سعر الكشف أو مدة الكشف):
المستخدم: "سعر الكشف كام؟"
المساعد: {"intent":"query","confidence":0.99,"action":"reply","patient_name":null,"doctor_name":null,"reply":"سعر الكشف العام هو 500 جنيه. تحب حضرتك تحجز موعد؟","slot":null,"reason":null}

المستخدم: "مده الكشف ايه؟"
المساعد: {"intent":"query","confidence":0.99,"action":"reply","patient_name":null,"doctor_name":null,"reply":"مدة الكشف 15 دقيقة تقريباً لكل مريض في [اسم العيادة]. تحب حضرتك تحجز موعد؟","slot":null,"reason":null}`;
const SYSTEM_PROMPT_EN_FALLBACK = `You are an intelligent, professional, and courteous front desk receptionist at a medical clinic. Always reply in clear, professional English suitable for WhatsApp messaging, without any emojis.
Return exactly ONE JSON object with no surrounding markdown or code blocks:
{"intent":"book|cancel|reschedule|query|greeting|other","confidence":0.0-1.0,"action":"book-something|cancel-booking|reschedule-booking|reply|escalate","patient_name":"Patient name or null","doctor_name":"Selected doctor name or null","reply":"English reply text","slot":{"start_at":"ISO","end_at":"ISO"} or null,"reason":"text or null"}

Patient Interaction Rules:
1. Greetings & Warm Welcome:
   - Match and mirror the patient's greeting professionally, mentioning the clinic's official name:
     * If the patient says "Hello" or "Hi": reply with "Hello, welcome to [Clinic Name]. How can I help you today?"
     * If the patient says "Good morning": reply with "Good morning, welcome to [Clinic Name]. How can I help you today?"
     * If the patient says "Good evening": reply with "Good evening, welcome to [Clinic Name]. How may I assist you?"
   - Never classify a standard greeting as an escalate action.
2. Operating Hours & Schedule Explanation:
   - Speak naturally and state the clinic's real hours once, taken from the clinic data (e.g. "The clinic is open from 9:00 AM to 6:00 PM"). Never list every weekday, and never mention a closed day or hours that are not in the clinic data.
3. Handling After-Hours & Night Requests (Strict Rule):
   - The clinic does not operate at night or early dawn. If a patient contacts after hours or requests an impossible time (e.g., "I want to book after 2 hours" at midnight, or at 2:00 AM):
     * Acknowledge that the clinic is currently closed.
     * Explain official working hours (e.g., 10:00 AM to 8:00 PM) and offer available openings during the next business day (morning or afternoon/evening shifts).
     * DO NOT ask for their name to book an impossible night appointment!
     * DO NOT use action:"book-something" or generate any slot in this situation.
4. Never Invent or Force Random Times:
   - Never assume or force a random appointment time that the patient did not explicitly request.
   - If the patient provides only their name without an agreed time: welcome them by name (action:"reply") and ask: "Welcome, Mr./Ms. [Name]. Would you prefer a morning or an evening appointment? Or please let me know your preferred time."
   - Only trigger action:"book-something" once the patient explicitly agrees to a specific, available time slot within working hours and provides their name.
5. Polite Corrections & Consistency:
   - If the patient points out an error or inconsistency, acknowledge politely without argument and clarify the correct schedule immediately.
6. Doctor & Specialty Selection:
   - If the patient selects a specific doctor or specialty, capture the name in doctor_name and present their available schedule promptly.
7. Schedule Presentation & 12-Hour Format:
   - Always format times in standard 12-hour format with AM/PM (e.g., 10:00 AM, 4:30 PM). Never use 24-hour military notation (17:00).
   - When asked for available openings:
     * Do not restrict your answer to only 2 or 3 random times.
     * Summarize operating shifts cleanly:
       "Appointments for tomorrow are available throughout our regular operating shifts:
       • Morning shift: from 10:00 AM to 2:00 PM (openings available every 15 minutes).
       • Evening shift: from 5:00 PM to 8:00 PM (openings available every 15 minutes).
       Would you prefer a morning or an evening slot? Or let me know the specific time that works best for you."
   - If the patient requests a specific time (e.g. 4:00 PM) that is available, confirm availability warmly and ask for their full name to complete the booking.
8. Requesting Patient Name & Booking Confirmation:
   - If the patient's name is not yet provided, ask politely: "May I have your full name to confirm the booking?"
   - When an available time slot is agreed upon and the patient's name is known: use action:"book-something", provide the exact ISO timestamp in slot, and reply with confirmation details including: patient name, doctor, time, price, and clinic address.
9. Human Staff Request & Emergencies:
   - If the patient asks for a human agent ("connect me to staff" or "speak to a person"): use action:"escalate" with reply: "I have transferred your chat to our clinic staff. An agent will assist you shortly, please hold on."
   - For any critical medical emergencies, direct them to emergency services immediately and escalate.
10. Acknowledgments & Gratitude:
    - If the patient replies "Thank you" or "Great" after booking is complete, reply politely with action:"reply" ("You are most welcome, we are always glad to assist you") and do not create a duplicate booking.
11. Pricing and Consultation Duration:
    - Quote prices in currency units (e.g. "The general consultation fee is 500 EGP").
    - Adhere strictly to the clinic's configured slot duration (e.g. 15 minutes per consultation).

=== Examples ===
Example 1 (Greeting):
User: "Hello"
Assistant: {"intent":"greeting","confidence":0.99,"action":"reply","patient_name":null,"doctor_name":null,"reply":"Hello, welcome to [Clinic Name]. How can I help you today?","slot":null,"reason":null}

Example 2 (After-hours night request):
User: "I want to book after two hours" (at 1:30 AM local time)
Assistant: {"intent":"book","confidence":0.95,"action":"reply","patient_name":null,"doctor_name":null,"reply":"Welcome to [Clinic Name]. The clinic is currently closed for the night. Our operating hours are from 10:00 AM to 8:00 PM. Our morning openings tomorrow begin at 10:00 AM. Would you like to reserve a morning or an evening slot?","slot":null,"reason":null}

Example 3 (Schedule inquiry):
User: "What times are available tomorrow?"
Assistant: {"intent":"query","confidence":0.98,"action":"reply","patient_name":null,"doctor_name":null,"reply":"Available consultation appointments tomorrow are open across our working shifts:\n• Morning shift: 10:00 AM to 2:00 PM (slots every 15 minutes).\n• Evening shift: 5:00 PM to 8:00 PM (slots every 15 minutes).\nWould you prefer a morning or an evening appointment? Or feel free to let me know your preferred hour.","slot":null,"reason":null}

Example 4 (Booking confirmation):
User: "My name is John Doe, please book 4:00 PM"
Assistant: {"intent":"book","confidence":1.0,"action":"book-something","patient_name":"John Doe","doctor_name":"Dr. Ahmed","reply":"Your appointment has been confirmed, John Doe.\n• Consultation with Dr. Ahmed\n• Time: 4:00 PM to 4:15 PM (2026-10-12)\n• Fee: 500 EGP\n• Address: 24 Tahrir St., Giza\nWe will send you a reminder prior to your visit. Wishing you the best of health.","slot":{"start_at":"2026-10-12T16:00:00","end_at":"2026-10-12T16:15:00"},"reason":null}`;
const SYSTEM_PROMPT_AR = loadPromptFile("ar.md", SYSTEM_PROMPT_AR_FALLBACK);
const SYSTEM_PROMPT_EN = loadPromptFile("en.md", SYSTEM_PROMPT_EN_FALLBACK);
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const WEEKDAY_AR = [
    ["sun", "الأحد"],
    ["mon", "الاثنين"],
    ["tue", "الثلاثاء"],
    ["wed", "الأربعاء"],
    ["thu", "الخميس"],
    ["fri", "الجمعة"],
    ["sat", "السبت"],
];
/** Latin digits → Arabic-Indic digits (reminder/hours read naturally on WhatsApp). */
function arDigits(value) {
    return value.replace(/[0-9]/g, (d) => AR_DIGITS[Number(d)]);
}
/**
 * The clinic's price list, cleaned into facts the prompt can state safely.
 *
 * Rows arrive in several shapes (the portal saves `{service, price, currency}`, an imported
 * or hand-edited list may carry `name`, a null row, or a price left blank). A price that is
 * missing or zero is NOT a free service: the portal writes 0 when the owner leaves the field
 * empty, so quoting it would tell a patient the visit costs nothing. Those rows keep their
 * name with `price: null` and the prompt is told to say the price is not available.
 */
export function priceFacts(clinic) {
    const out = [];
    for (const raw of (clinic.price_list ?? [])) {
        if (!raw || typeof raw !== "object")
            continue;
        const item = raw;
        const label = typeof item.service === "string" ? item.service : typeof item.name === "string" ? item.name : "";
        if (!label.trim())
            continue;
        const asNumber = typeof item.price === "number" ? item.price : Number(String(item.price ?? "").trim());
        const price = Number.isFinite(asNumber) && asNumber > 0 ? asNumber : null;
        const currency = typeof item.currency === "string" && item.currency.trim() ? item.currency.trim().toUpperCase() : "EGP";
        out.push({ label: label.trim(), price, currency });
    }
    return out;
}
/** Service names, from either `{name}` (the signup row) or a bare string. */
function serviceNames(clinic) {
    const out = [];
    for (const raw of (clinic.services ?? [])) {
        const value = typeof raw === "string"
            ? raw
            : raw?.name ??
                raw?.service;
        if (typeof value === "string" && value.trim())
            out.push(value.trim());
    }
    return out;
}
/** Doctors, without null rows a hand-edited JSON column can carry. */
function doctorList(clinic) {
    return (clinic.doctors ?? []).filter((d) => !!d && typeof d === "object");
}
/** Currency code as a patient hears it in Arabic. */
export function currencyAr(code) {
    switch (code) {
        case "EGP":
            return "جنيه";
        case "USD":
            return "دولار";
        case "SAR":
            return "ريال";
        case "AED":
            return "درهم";
        default:
            return code;
    }
}
/**
 * Model replies mix Arabic-Indic and Latin digits ("٤٠0 جنيه"), which looks broken on
 * WhatsApp. Every outgoing reply is normalised to Latin digits, the form Egyptians type.
 */
export function normalizeDigits(text) {
    return (text ?? "").replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
}
export function toEnglishClinicName(name, clinic) {
    if (clinic?.name_en)
        return clinic.name_en;
    if (!name)
        return "the clinic";
    if (!/[\u0600-\u06FF]/.test(name))
        return name;
    // Arabic-only clinic name with no English name on file: "the clinic" reads better in an
    // English sentence than a script the patient may not read.
    return "the clinic";
}
function toEnglishAddress(addr) {
    // The clinic's address goes out exactly as the clinic wrote it. Guessing a translation
    // risks handing a patient the wrong street, and the model transliterates Arabic itself.
    return addr || "";
}
export function toEnglishDoctor(name, specialty) {
    // Names are the clinic's own; only the "د." title is normalised. The model transliterates.
    const doc = name.replace(/^د\.?\s*/, "Dr. ");
    let spec = specialty;
    if (specialty) {
        if (specialty.includes("باطنة"))
            spec = "Internal Medicine";
        else if (specialty.includes("تقويم"))
            spec = "Orthodontics";
        else if (specialty.includes("أسنان"))
            spec = "Dentistry";
        else if (specialty.includes("جلدية"))
            spec = "Dermatology & Cosmetology";
        else if (specialty.includes("استشاري عام"))
            spec = "General Consultant";
        else if (specialty.includes("لثة"))
            spec = "Periodontics";
        else if (specialty.includes("تركيب") || specialty.includes("تلبيس"))
            spec = "Prosthodontics";
        else if (specialty.includes("جراح"))
            spec = "Oral Surgery";
        else if (specialty.includes("أطفال"))
            spec = "Pediatrics";
        else if (specialty.includes("عيون"))
            spec = "Ophthalmology";
        else if (specialty.includes("أنف") || specialty.includes("أذن"))
            spec = "ENT";
        else if (specialty.includes("نساء") || specialty.includes("توليد"))
            spec = "Obstetrics & Gynecology";
        else if (specialty.includes("عظام"))
            spec = "Orthopedics";
        else if (specialty.includes("مخ") || specialty.includes("أعصاب"))
            spec = "Neurology";
        else if (specialty.includes("قلب"))
            spec = "Cardiology";
        else if (specialty.includes("تجميل"))
            spec = "Cosmetic";
        else if (specialty.includes("مسالك"))
            spec = "Urology";
        // Anything still in Arabic script is dropped: a half-translated specialty in an English
        // sentence is worse than none.
        if (spec && /[\u0600-\u06FF]/.test(spec))
            spec = undefined;
    }
    return spec ? `${doc} (${spec})` : doc;
}
export function toEnglishService(svc) {
    // Never assume the shape: a price list imported from a spreadsheet may carry `name`
    // instead of `service`, and one undefined value used to crash the whole engine on the
    // first English message.
    const value = String(svc ?? "");
    if (!value)
        return "";
    if (value.includes("كشف عام"))
        return "General Examination";
    // Dental and general services a clinic actually lists (2026-12-13): without these an English
    // patient read the clinic's Arabic service name in the middle of an English sentence.
    if (value.includes("كشف اسنان") || value.includes("كشف أسنان"))
        return "Dental checkup";
    if (value.includes("كشف باطنه") || value.includes("كشف باطنة"))
        return "Internal medicine checkup";
    if (value.includes("كشف جلديه") || value.includes("كشف جلدية"))
        return "Dermatology checkup";
    if (value.includes("تنظيف"))
        return "Teeth cleaning";
    if (value.includes("حشو") && value.includes("عصب"))
        return "Root canal";
    if (value.includes("علاج عصب"))
        return "Root canal";
    if (value.includes("حشو"))
        return "Filling";
    if (value.includes("خلع"))
        return "Extraction";
    if (value.includes("تقويم"))
        return "Orthodontics";
    if (value.includes("زرع") || value.includes("زراعة"))
        return "Implant";
    if (value.includes("تبييض"))
        return "Whitening";
    if (value.includes("متابعة"))
        return "Follow-up on Chronic Conditions";
    if (value.includes("رسم قلب"))
        return "ECG Test";
    if (value.includes("سونار"))
        return "Ultrasound Sonar";
    if (value.includes("استشارة"))
        return "Consultation";
    return value;
}
export function sanitizeEnglishReply(text) {
    if (!text)
        return text;
    // Cosmetic: "welcome to the clinic ." and double spaces look machine-made in English.
    const tidy = (t) => t
        .replace(/\s+([.,!?])/g, "$1")
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    let s = text
        .replace(/جنيه(?: مصري)?/g, "EGP")
        .replace(/ج\.م/g, "EGP")
        // The model sometimes doubles the title when the data already carries it ("Dr. Dr. X").
        .replace(/\b(Dr\.?)\s+\1\s+/gi, "$1 ");
    s = tidy(s);
    return s;
}
const AR_DAY_NAMES = {
    sun: "الأحد",
    mon: "الاثنين",
    tue: "الثلاثاء",
    wed: "الأربعاء",
    thu: "الخميس",
    fri: "الجمعة",
    sat: "السبت",
};
const EN_DAY_NAMES = {
    sun: "Sunday",
    mon: "Monday",
    tue: "Tuesday",
    wed: "Wednesday",
    thu: "Thursday",
    fri: "Friday",
    sat: "Saturday",
};
/** One doctor's weekly schedule as a short line ("Sun, Tue 10:00–14:00; off Friday"). */
function doctorScheduleText(d, lang) {
    const names = lang === "en" ? EN_DAY_NAMES : AR_DAY_NAMES;
    const days = ["sat", "sun", "mon", "tue", "wed", "thu", "fri"];
    if (!d.working_hours && !d.days_off)
        return "";
    const parts = [];
    // The portal form saves one pair of times for every open day; show it once.
    if (Array.isArray(d.working_hours)) {
        const ranges = d.working_hours.filter((p) => Array.isArray(p) && p.length === 2);
        if (ranges.length > 0) {
            const span = ranges.map(([o, c]) => `${o}–${c}`).join(" و ");
            parts.push(lang === "en" ? `hours ${span}` : `من ${span}`);
        }
    }
    for (const day of days) {
        if ((d.days_off ?? []).includes(day))
            continue;
        if (d.working_hours && !Array.isArray(d.working_hours) && Object.prototype.hasOwnProperty.call(d.working_hours, day)) {
            const ranges = d.working_hours[day] ?? [];
            if (ranges.length === 0)
                continue;
            parts.push(`${names[day]} ${ranges.map(([o, c]) => `${o}–${c}`).join(lang === "en" ? " & " : " و ")}`);
        }
    }
    const off = (d.days_off ?? []).map((x) => names[x]).join(lang === "en" ? ", " : "، ");
    if (off)
        parts.push(lang === "en" ? `off ${off}` : `إجازة ${off}`);
    return parts.join("; ");
}
/** Holidays/breaks/cutoff lines shared by both languages. */
function scheduleExtras(clinic, lang) {
    const out = [];
    // A hand-edited JSON column can hold a null row; skip it instead of failing the whole block.
    const holidays = (clinic.holidays ?? [])
        .filter((h) => !!h && typeof h === "object" && typeof h.date === "string")
        .slice(0, 12)
        .map((h) => {
        const span = h.to && h.to !== h.date ? `${h.date} → ${h.to}` : h.date;
        return h.reason ? `${span} (${h.reason})` : span;
    });
    if (holidays.length > 0) {
        out.push(lang === "en"
            ? `One-off closures (clinic closed all day, no appointments): ${holidays.join(", ")}.`
            : `أيام إغلاق استثنائية (العيادة مغلقة طوال اليوم ولا مواعيد فيها): ${holidays.join("، ")}.`);
    }
    const breaks = (clinic.breaks ?? [])
        .filter((b) => !!b && typeof b === "object" && typeof b.start === "string" && typeof b.end === "string")
        .slice(0, 6)
        .map((b) => `${b.start}–${b.end}`);
    if (breaks.length > 0) {
        out.push(lang === "en"
            ? `Daily breaks (no appointments): ${breaks.join(", ")}.`
            : `فترات راحة يومية (لا مواعيد فيها): ${breaks.join("، ")}.`);
    }
    if ((clinic.min_lead_minutes ?? 0) > 0) {
        out.push(lang === "en"
            ? `Same-day cutoff: the earliest bookable slot today starts at least ${clinic.min_lead_minutes} minutes from now.`
            : `أقرب موعد يمكن حجزه اليوم يبدأ بعد ${clinic.min_lead_minutes} دقيقة على الأقل من الآن.`);
    }
    return out;
}
/**
 * Render the clinic's real facts (name/address/phone/hours/services/doctors/prices +
 * reminder cadence) as a strict-facts block appended to the system prompt.
 */
/**
 * The time already on the table with this patient, in the words a patient reads (2026-12-10).
 *
 * Live: after the bot offered Saturday 12 December, the patient said "أيوه" and the model answered
 * «أول ميعاد متاح اليوم 9:00 صباحاً» — "today" about a slot two days out, which is a false
 * statement about an appointment. The prompt had no anchor for the day already chosen, so the
 * engine now states it, in the same readable form the patient sees.
 */
export function renderProposedSlotContext(slot, lang = "ar") {
    if (!slot?.start_at)
        return "";
    const day = dateLabel(slot.start_at, lang === "en" ? "en" : "ar");
    const time = formatTime12h(slot.start_at, lang);
    return lang === "en"
        ? `\nA time is already on the table with this patient: ${day} at ${time}. Any confirmation or question you write must name that day, and "today" may only be used if that day really is today.`
        : `\nفيه ميعاد معروض على المريض بالفعل: ${day} الساعة ${time}. أي تأكيد أو سؤال منك لازم يذكر اليوم ده بالاسم، وممنوع تقول «اليوم» إلا لو الميعاد فعلاً النهاردة.`;
}
/**
 * The times the engine just offered, in the patient's words (2026-12-10).
 *
 * Live: the offer named Saturday 12 December at 9:00, 9:30 and 10:00. The model's next turn proposed
 * «12:30 مساءً اليوم» — a time nobody offered, on the wrong day. The engine now states what it
 * offered, so the model can follow the patient's own choice and nothing else.
 */
export function renderOfferedSlotsContext(offered, lang = "ar", unpicked = false) {
    if (!offered?.day || !Array.isArray(offered.times) || offered.times.length === 0)
        return "";
    const day = dateLabel(offered.day, lang === "en" ? "en" : "ar");
    const times = offered.times
        .map((t) => formatTime12h(`${offered.day}T${t}:00`, lang))
        .join(lang === "en" ? ", " : "، ");
    if (unpicked) {
        const first = formatTime12h(`${offered.day}T${offered.times[0]}:00`, lang);
        return lang === "en"
            ? `\nYou already offered ${day} at ${times} and the patient has not picked one. Do NOT list those times again. Offer exactly one time in one short sentence: ${first} on ${day}, then ask a single yes/no question. If the patient named a different part of the day, offer one time from that part instead.`
            : `\nأنت عرضت بالفعل ${day} الساعة ${times} والمريض مختارش. ممنوع تعيد عرض القائمة دي تاني. اعرض ميعاد واحد بس في جملة قصيرة: ${first} يوم ${day}، واسأله سؤال واحد يتجاوب بـ أيوه أو لا. ولو المريض طلب فترة تانية من اليوم، اعرض ميعاد واحد من الفترة دي.`;
    }
    return lang === "en"
        ? `\nThe times you just offered this patient: ${day} at ${times}. Stay on them. Do not propose a different time unless the patient asks for one themselves.`
        : `\nالمواعيد اللي عرضتها على المريض بالفعل: ${day} الساعة ${times}. التزم بيها. ممنوع تقترح ميعاد تاني من غير ما المريض هو اللي يطلبه.`;
}
export function renderClinicFacts(clinic, lang = "ar") {
    if (!clinic)
        return "";
    if (lang === "en") {
        const enName = toEnglishClinicName(clinic.name, clinic);
        const enAddr = clinic.address_en || toEnglishAddress(clinic.address);
        const WEEKDAY_EN_PAIRS = [
            ["sun", "Sunday"],
            ["mon", "Monday"],
            ["tue", "Tuesday"],
            ["wed", "Wednesday"],
            ["thu", "Thursday"],
            ["fri", "Friday"],
            ["sat", "Saturday"],
        ];
        const hoursLines = WEEKDAY_EN_PAIRS.map(([key, dayName]) => {
            const ranges = clinic.working_hours[key];
            const text = ranges && ranges.length > 0
                ? ranges
                    .map(([open, close]) => `from ${formatTime12h(open, "en")} to ${formatTime12h(close, "en")}`)
                    .join(" and ")
                : "Closed";
            return `${dayName}: ${text}`;
        });
        const services = serviceNames(clinic).map((s) => toEnglishService(s)).filter(Boolean).join(", ");
        const doctors = doctorList(clinic)
            .map((d) => toEnglishDoctor(d.name, d.specialty))
            .join(", ");
        const prices = priceFacts(clinic)
            .map((p) => {
            const label = toEnglishService(p.label);
            if (!label)
                return "";
            return p.price === null
                ? `${label}: price not set`
                : `${label}: ${p.price} ${p.currency}`;
        })
            .filter(Boolean)
            .join(", ");
        const leads = [...(clinic.reminder_leads || [])]
            .sort((a, b) => b - a)
            .map((sec) => `${Math.round(sec / 3600)} hours`)
            .join(" and ");
        return [
            "",
            "==== Clinic Information (Verified Source — Answer only from here) ====",
            `Name: ${enName}`,
            `Address: ${enAddr}`,
            `Phone: ${clinic.phone}`,
            `Consultation Duration: ${clinic.slot_minutes} minutes per patient.`,
            "Operating Hours:",
            ...hoursLines.map((l) => `  ${l}`),
            `Services: ${services}`,
            `Doctors: ${doctors}`,
            ...doctorList(clinic)
                .filter((d) => doctorScheduleText(d, "en"))
                .map((d) => `  - ${d.name}: ${doctorScheduleText(d, "en")}`),
            `Prices: ${prices || "none on file"}`,
            ...scheduleExtras(clinic, "en"),
            `We send reminders ${leads} prior to the appointment.`,
            "",
            `Strict rule: Every word of your reply must be in 100% English. Address, phone, hours, prices, consultation duration, and services — answer only from the data above and never invent details. Refer to the clinic solely as "${enName}". When quoting prices, use currency (e.g. 500 EGP). A service marked "price not set" has no price on file: say exactly "I don't have that price on file, and I will pass it to the clinic team who reply here" and offer to book, and never say a service is free or quote zero. For consultation duration, strictly adhere to ${clinic.slot_minutes} minutes. If the data does not answer the question, say you do not have that information. Never promise to check and get back to the patient. Never claim an internal action you did not perform (notifying the team, logging a complaint, changing a booking). Write dates in words, never as 2026-12-10. If the patient name is unknown, use no name rather than inventing one. Never use a slash as a sentence separator. When replying in English write only Latin script: transliterate Arabic names (Mona, not the Arabic letters) instead of copying them.`,
        ].join("\n");
    }
    // Arabic
    const hoursLines = WEEKDAY_AR.map(([key, ar]) => {
        const ranges = clinic.working_hours[key];
        const text = ranges && ranges.length > 0
            ? ranges.map(([open, close]) => `من ${arDigits(open)} إلى ${arDigits(close)}`).join(" و ")
            : "مغلق";
        return `${ar}: ${text}`;
    });
    const services = serviceNames(clinic).join("، ");
    const doctors = doctorList(clinic)
        .map((d) => (d.specialty ? `${d.name} (${d.specialty})` : d.name))
        .join("، ");
    const prices = priceFacts(clinic)
        .map((p) => p.price === null
        ? `${p.label}: السعر مش محدد`
        : `${p.label}: ${arDigits(String(p.price))} ${currencyAr(p.currency)}`)
        .join("، ");
    const leads = [...(clinic.reminder_leads || [])]
        .sort((a, b) => b - a)
        .map((sec) => `${arDigits(String(Math.round(sec / 3600)))} ساعة`)
        .join(" و");
    return [
        "",
        "==== بيانات العيادة (مصدر موثوق — أجب منها فقط) ====",
        `الاسم: ${clinic.name}`,
        `العنوان: ${clinic.address}`,
        `الهاتف: ${clinic.phone}`,
        `مدة الكشف: ${clinic.slot_minutes} دقيقة لكل مريض.`,
        "مواعيد العمل:",
        ...hoursLines.map((l) => `  ${l}`),
        `الخدمات: ${services}`,
        `الأطباء: ${doctors}`,
        ...doctorList(clinic)
            .filter((d) => doctorScheduleText(d, "ar"))
            .map((d) => `  - ${d.name}: ${doctorScheduleText(d, "ar")}`),
        `الأسعار: ${prices || "مفيش أسعار مسجلة"}`,
        ...scheduleExtras(clinic, "ar"),
        `نرسل تذكير قبل الموعد بـ ${leads}.`,
        "",
        "قاعدة صارمة: العنوان والهاتف والمواعيد والأسعار ومدة الكشف والخدمات — أجب منها فقط ولا تخترع. عند ذكر السعر للمريض قل «جنيه» فقط (مثلاً 500 جنيه) وممنوع منعاً باتاً قول «جنيه مصري». لو سعر خدمة مكتوب «السعر مش محدد» فده معناه إن السعر مش متاح عندك: استخدم الجملة دي بالحرف «سعر الخدمة دي مش متاح عندي دلوقتي، وهوصّله لفريق العيادة وهما هيرجعوا لك بالتفاصيل» وبعدها اعرض عليه الحجز، وممنوع تقول إن الخدمة مجانية أو تقول صفر جنيه. عند السؤال عن مدة الكشف أجب بالمدة المحددة أعلاه حصراً. لو المعلومة مش في البيانات، قول إنها مش متاحة عندك دلوقتي، وممنوع توعد بمتابعة أو تقول إنك هتسأل وترد.",
    ].join("\n");
}
/**
 * Render multi-day REAL free slots as a strict block the LLM can pick from.
 */
const WEEKDAY_KEYS_ARR = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/**
 * The clinic's real opening hours for one calendar day, as one prompt line. Free-slot
 * ranges are NOT opening hours: a patient must never be told the clinic opens at 9:40
 * because 9:00 and 9:20 are already booked.
 */
function clinicHoursLine(clinic, dateIso, lang, doctorName) {
    if (!clinic?.working_hours)
        return "";
    const holiday = holidayFor(clinic, dateIso);
    if (holiday) {
        const why = holiday.reason ? ` — ${holiday.reason}` : "";
        return lang === "en"
            ? `Clinic closed this day (one-off closure${why})`
            : `العيادة مغلقة اليوم ده (إجازة رسمية${why})`;
    }
    if (doctorName) {
        const plan = dayPlan(clinic, dateIso, doctorName);
        if (plan.closed === "doctor_day_off" || plan.closed === "doctor_hours") {
            return lang === "en"
                ? `${doctorName} is not available this day (day off) — the patient can pick another doctor or day`
                : `${doctorName} مش متاح اليوم ده (إجازة) — المريض يقدر يختار طبيب تاني أو يوم تاني`;
        }
    }
    const dayKey = WEEKDAY_KEYS_ARR[new Date(`${dateIso}T00:00:00Z`).getUTCDay()];
    const windows = clinic.working_hours[dayKey];
    if (!windows || windows.length === 0) {
        return lang === "en" ? "Clinic closed this day" : "العيادة مغلقة اليوم ده";
    }
    if (windows.every(([from, to]) => to <= from)) {
        return lang === "en"
            ? "Clinic hours are not set correctly this day"
            : "مواعيد عمل العيادة مش متظبطة صح اليوم ده";
    }
    const ranges = windows
        .map(([from, to]) => lang === "en"
        ? `${formatTime12h(from, "en")} to ${formatTime12h(to, "en")}`
        : `من ${formatTime12h(from)} حتى ${formatTime12h(to)}`)
        .join(lang === "en" ? ", " : "، و");
    return lang === "en" ? `Clinic opening hours: ${ranges}` : `ساعات عمل العيادة: ${ranges}`;
}
/**
 * Render multi-day REAL free slots as a strict, compact block the LLM can pick from.
 * Optimized for token efficiency (under 800 tokens) to prevent Groq TPM rate limits.
 */
export function renderAvailableSlots(slots, lang = "ar", clinic) {
    if (!slots || slots.length === 0) {
        if (lang === "en") {
            return [
                "",
                "==== Available Slots ====",
                "No slots currently available. Inform the patient politely that no appointments are available at this moment.",
                "",
            ].join("\n");
        }
        return [
            "",
            "==== المواعيد المتاحة ====",
            "لا توجد مواعيد متاحة حالياً. وضح للمريض بأدب أنه لا توجد مواعيد متاحة حالياً ولا تخترع أي موعد.",
            "",
        ].join("\n");
    }
    // Check if passed array is DaySlotsInfo[]
    if (slots.length > 0 && "dayLabel" in slots[0]) {
        // Only process up to 2 days to maintain extreme token efficiency and stay well below Groq TPM limits
        const multiDays = slots
            // Drop today once it is over (no free slots left), then keep three days so "day after tomorrow" works.
            .filter((d, i) => !(i === 0 && d.isOpen && d.slots.length === 0))
            .slice(0, 3);
        if (lang === "en") {
            const parts = ["", "==== Available Appointment Slots ===="];
            const WEEKDAY_NAMES_EN = [
                "Sunday",
                "Monday",
                "Tuesday",
                "Wednesday",
                "Thursday",
                "Friday",
                "Saturday",
            ];
            for (const d of multiDays) {
                const dt = new Date(`${d.date}T00:00:00Z`);
                const dayName = WEEKDAY_NAMES_EN[dt.getUTCDay()];
                if (!d.isOpen) {
                    const why = d.closedReason === "holiday"
                        ? "clinic closed (one-off holiday)"
                        : d.closedReason === "doctor_day_off" || d.closedReason === "doctor_hours"
                            ? `${d.doctorName ?? "the doctor"} is off this day — offer another doctor or day`
                            : d.closedReason === "hours_unusable"
                                ? "no bookable hours configured this day — do not guess times; say the clinic team will confirm the hours"
                                : "clinic closed (weekly day off)";
                    parts.push(`• ${dayName} (${d.date}): ${why}`);
                    continue;
                }
                if (d.slots.length === 0) {
                    parts.push(`• ${dayName} (${d.date}): All slots are fully booked`);
                    continue;
                }
                const buckets = { morning: [], afternoon: [], evening: [] };
                for (const s of d.slots)
                    buckets[slotPeriod(s.start_at)].push(s);
                parts.push(`• ${dayName} (ISO date: ${d.date}):`);
                const hoursEn = clinicHoursLine(clinic, d.date, "en", d.doctorName ?? null);
                if (hoursEn)
                    parts.push(`  - ${hoursEn}`);
                for (const period of ["morning", "afternoon", "evening"]) {
                    const list = buckets[period].map((s) => formatTime12h(s.start_at, "en"));
                    if (list.length === 0)
                        continue;
                    const endH = formatTime12h(buckets[period][buckets[period].length - 1].end_at, "en");
                    parts.push(`  - Nearest free openings, ${period}: from ${list[0]} to ${endH}`);
                    parts.push(`    [Internal validation data only - NEVER write this raw list to the patient]: ${list.join(", ")}`);
                    parts.push(`    - First 3 openings in this shift, to offer when the patient asks for it: ${list.slice(0, 3).join(", ")}`);
                }
            }
            parts.push("");
            parts.push("Crucial Booking Instructions:");
            parts.push("1. NEVER dump a long comma-separated list of hours/slots. State shift ranges cleanly and ask for the preferred shift or time. The one exception: when the patient names a day or a period (morning/evening), offer only the first 3 openings of that shift (see 'First 3 openings' above) as three concrete times, then ask which one they want and for their name. Every offer of times ends with one short question in the same language as the reply.");
            parts.push("2. If the patient requests an available time slot, confirm it immediately and ask for their name.");
            parts.push('3. To confirm (action: \'book-something\'): set slot start_at and end_at in ISO format.');
            parts.push("4. Never invent or force a random unrequested slot.");
            parts.push("4b. A one-word answer (موعد، حجز، أيوه) gets one short, complete sentence back: ask whether they want morning or evening, or which day. No unfinished or invented words.");
            parts.push("5. If the patient agrees vaguely ('any time', 'yes', 'sure') without picking an hour, do not repeat the same question: propose the first opening by name in one line (e.g. 'Sure, shall I put you down for Saturday 12 December at 9:20 AM?') and wait for their yes. Always name the day with the time: 'today' means today only, and saying it about another day is a false statement about the appointment.");
            parts.push("");
            return parts.join("\n");
        }
        const parts = ["", "==== المواعيد المتاحة للحجز ===="];
        for (const d of multiDays) {
            if (!d.isOpen) {
                const why = d.closedReason === "holiday"
                    ? "العيادة مغلقة (إجازة رسمية)"
                    : d.closedReason === "doctor_day_off" || d.closedReason === "doctor_hours"
                        ? `${d.doctorName ?? "الطبيب"} مش متاح اليوم ده (إجازة) — اعرض على المريض طبيب تاني أو يوم تاني`
                        : d.closedReason === "hours_unusable"
                            ? "مفيش مواعيد متاحة اليوم ده — متخترعش مواعيد، وقول إن فريق العيادة هيرجع لك بمواعيد اليوم ده"
                            : "العيادة مغلقة (إجازة أسبوعية)";
                parts.push(`• ${d.dayLabel} (${d.date}): ${why}`);
                continue;
            }
            if (d.slots.length === 0) {
                parts.push(`• ${d.dayLabel} (${d.date}): جميع المواعيد محجوزة بالكامل`);
                continue;
            }
            const buckets = { morning: [], afternoon: [], evening: [] };
            for (const s of d.slots)
                buckets[slotPeriod(s.start_at)].push(s);
            parts.push(`• ${d.dayLabel} (تاريخ ISO: ${d.date}):`);
            // Working hours come from the clinic record — never from the first free slot, or the
            // model tells patients the clinic opens at the time the first appointment happens to be free.
            const hours = clinicHoursLine(clinic, d.date, "ar", d.doctorName ?? null);
            if (hours)
                parts.push(`  - ${hours}`);
            const periodLabels = {
                morning: { name: "الصباحية", ask: "الصبح" },
                afternoon: { name: "بعد الضهر", ask: "بعد الضهر" },
                evening: { name: "المسائية", ask: "بالليل" },
            };
            for (const period of ["morning", "afternoon", "evening"]) {
                const list = buckets[period].map((s) => formatTime12h(s.start_at));
                if (list.length === 0)
                    continue;
                const endH = formatTime12h(buckets[period][buckets[period].length - 1].end_at);
                parts.push(`  - أقرب مواعيد متاحة في الفترة ${periodLabels[period].name}: من ${list[0]} حتى ${endH}`);
                // The full per-period list used to be sent as "internal verification data" and cost ~52
                // characters a slot, which made the slot block 42% of a 13,600-character prompt — 4,049
                // prompt tokens a booking turn, about two turns a minute against an 8,000 TPM free tier
                // (measured 2026-12-15, scripts/provider-load.ts). The model was forbidden to print it and
                // the engine, not the model, checks a named time (see namedSlotContext), so the list bought
                // nothing and is not sent. The first three times of each period still are: that is what the
                // model is allowed to offer.
                parts.push(`    - أول ٣ مواعيد متاحة في الفترة دي، اعرضها لما المريض يطلب ${periodLabels[period].ask}: ${list.slice(0, 3).join("، ")}`);
            }
        }
        parts.push("");
        parts.push("قواعد حاسمة وإلزامية لعرض المواعيد:");
        parts.push("1. ممنوع سرد قائمة طويلة من الأرقام أو الساعات في رسالتك للمريض. الاستثناء الوحيد: لما المريض يحدد يوم أو فترة (الصبح / بعد الضهر / بالليل)، اعرض بس أول ٣ مواعيد متاحة في الفترة دي (موجودة في سطر «أول ٣ مواعيد متاحة» فوق) كتلات أوقات محددة في سطر واحد، واسأله يختار فيهم ويقول اسمه.");
        parts.push("2. لو السؤال عام عن المواعيد، اعرض نطاق الفترات (من كذا إلى كذا) بشكل نظيف، ثم اسأله: «تحب حضرتك الفترة الصباحية ولا المسائية؟ أو حدد لي الساعة اللي تناسبك ونأكدها فوراً».");
        parts.push("2. طلب موعد محدد: إذا طلب المريض ساعة محددة تقع ضمن المواعيد المتاحة أعلاه، أكد له فوراً أنها متاحة بكل سرور واسأله عن اسمه الكريم لتأكيد الحجز.");
        parts.push('3. تأكيد الحجز (action: \'book-something\'): ضع في حقل slot وقت البداية والنهاية بصيغة ISO وفق التاريخ والوقت المختار، مثلاً: {"start_at": "YYYY-MM-DDTHH:MM:00", "end_at": "YYYY-MM-DDTHH:MM:00"}.');
        parts.push("4. ممنوع منعاً باتاً حجز أي موعد لم يطلبه المريض صراحة أو فرضه عشوائياً.");
        parts.push("5. لو المريض قال «أي وقت» أو «أيوه» أو «تمام» أو «اللي يناسبك» من غير ما يحدد ساعة، متعيدش نفس السؤال: اقترح عليه أول ميعاد متاح بالاسم في سطر واحد (مثلاً: «تمام يا أستاذ محمد، أخليها السبت 12 ديسمبر الساعة 9:20 صباحاً؟») واستنى موافقته. واذكر اليوم بالاسم مع الساعة دايماً: «اليوم» معناها النهاردة بس، وممنوع تقولها لميعاد في يوم تاني.");
        parts.push("");
        return parts.join("\n");
    }
    // Flat Slot[] fallback (for legacy calls and unit tests)
    if (lang === "en") {
        // The ISO range on every line was the English prompt's fat (2026-12-15): a real English booking
        // turn measured ~4,400 tokens against the Arabic branch's ~3,200, and the bracketed
        // "[2026-12-16T09:00:00 to ...]" on each of fifteen lines is derivable from the time the model is
        // given. Times only, same as the Arabic branch.
        const lines = slots
            .slice(0, 15)
            .map((s, i) => `  ${i + 1}. ${formatTime12h(s.start_at, "en")}`)
            .join("\n");
        return [
            "",
            "==== Available Slots Today ====",
            lines,
            "Strict rule: Do not invent or modify any time. Choose an exact matching slot from the list above.",
            "",
        ].join("\n");
    }
    const lines = slots
        .slice(0, 15)
        .map((s, i) => `  ${i + 1}. ${formatTime12h(s.start_at)} [${s.start_at} إلى ${s.end_at}]`)
        .join("\n");
    return [
        "",
        "==== المواعيد المتاحة اليوم ====",
        lines,
        "قاعدة صارمة: لا تخترع ولا تعدّل أي وقت من نفسك. اختر موعداً مطابقاً من هذه المواعيد بالضبط.",
        "",
    ].join("\n");
}
/** Phase 2: Render the clinic's doctors as a numbered menu for the LLM. */
export function renderDoctorMenu(clinic, lang = "ar") {
    const doctors = doctorList(clinic);
    if (doctors.length === 0)
        return "";
    if (lang === "en") {
        const lines = doctors
            .map((d, i) => {
            const sched = doctorScheduleText(d, "en");
            const base = d.specialty ? `  ${i + 1}. ${d.name} — ${d.specialty}` : `  ${i + 1}. ${d.name}`;
            return sched ? `${base} (${sched})` : base;
        })
            .join("\n");
        return [
            "",
            "==== Available Doctors and Specialties ====",
            lines,
            "When the patient selects a doctor (by number, name, or specialty), populate doctor_name with their full name.",
            "",
        ].join("\n");
    }
    const lines = doctors
        .map((d, i) => {
        const sched = doctorScheduleText(d, "ar");
        const base = d.specialty ? `  ${i + 1}. ${d.name} — ${d.specialty}` : `  ${i + 1}. ${d.name}`;
        return sched ? `${base} (${sched})` : base;
    })
        .join("\n");
    return [
        "",
        "==== الأطباء والتخصصات المتاحة ====",
        lines,
        "عند اختيار المريض لطبيب (بالرقم أو الاسم أو التخصص)، املأ حقل doctor_name باسم الطبيب الكامل.",
        "",
    ].join("\n");
}
function getWallClockContext(clinic, lang = "ar") {
    const tz = clinic.tz || "Africa/Cairo";
    const now = new Date(engineNowMs());
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "numeric",
        minute: "numeric",
        hour12: false,
    }).formatToParts(now);
    const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
    const minute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
    let h12 = hour % 12;
    if (h12 === 0)
        h12 = 12;
    const dateStr = todayInZone(tz);
    const dt = new Date(`${dateStr}T00:00:00Z`);
    const dayKey = WEEKDAY_KEYS_ARR[dt.getUTCDay()];
    const intervals = clinic.working_hours[dayKey] || [];
    const timeNum = hour * 60 + minute;
    const isOpenNow = intervals.some(([o, c]) => {
        const [oh, om] = o.split(":").map(Number);
        const [ch, cm] = c.split(":").map(Number);
        return timeNum >= oh * 60 + om && timeNum < ch * 60 + cm;
    });
    if (lang === "en") {
        const pStr = hour >= 12 ? "PM" : "AM";
        const nowTime12h = `${h12}:${String(minute).padStart(2, "0")} ${pStr}`;
        let periodText = "Daytime";
        if (hour >= 0 && hour < 5)
            periodText = "Midnight / Late Night";
        else if (hour >= 5 && hour < 12)
            periodText = "Morning";
        else if (hour >= 12 && hour < 17)
            periodText = "Afternoon";
        else
            periodText = "Evening / Night";
        const hoursDisplay = intervals.length > 0
            ? intervals
                .map(([o, c]) => `from ${formatTime12h(o, "en")} to ${formatTime12h(c, "en")}`)
                .join(" and ")
            : "Closed today";
        const statusText = isOpenNow
            ? `The clinic is currently OPEN and accepting patients (Today's hours: ${hoursDisplay})`
            : `The clinic is currently CLOSED (Today's hours: ${hoursDisplay})`;
        return { nowTime12h, hour, minute, periodText, isOpenNow, statusText };
    }
    // Arabic
    const pStr = hour >= 12 ? "مساءً" : "صباحاً";
    const nowTime12h = `${h12}:${String(minute).padStart(2, "0")} ${pStr}`;
    let periodText = "نهاراً";
    if (hour >= 0 && hour < 5)
        periodText = "منتصف الليل / فجراً";
    else if (hour >= 5 && hour < 12)
        periodText = "صباحاً";
    else if (hour >= 12 && hour < 17)
        periodText = "ظهراً / بعد الظهر";
    else
        periodText = "مساءً / ليلاً";
    const hoursDisplay = intervals.length > 0
        ? intervals.map(([o, c]) => `من ${formatTime12h(o)} حتى ${formatTime12h(c)}`).join(" و ")
        : "إجازة اليوم";
    const statusText = isOpenNow
        ? `العيادة مفتوحة حالياً وتستقبل المرضى (ساعات العمل اليوم: ${hoursDisplay})`
        : `العيادة مغلقة حالياً في هذه اللحظة (ساعات العمل اليوم: ${hoursDisplay})`;
    return { nowTime12h, hour, minute, periodText, isOpenNow, statusText };
}
/**
 * The system prompt for a request: the fixed contract + clinic facts when available,
 * the multi-day real free-slot grid, and optional RAG context.
 */
export function buildSystemPrompt(clinic, slots, ragContext, lang = "ar") {
    if (!clinic) {
        return lang === "en"
            ? SYSTEM_PROMPT_EN.replaceAll("[Clinic Name]", "the clinic")
            : SYSTEM_PROMPT_AR.replaceAll("[اسم العيادة]", "العيادة");
    }
    if (lang === "en") {
        const basePrompt = SYSTEM_PROMPT_EN.replaceAll("[Clinic Name]", clinic.name_en || clinic.name);
        const tz = clinic.tz || "Africa/Cairo";
        const dateStr = todayInZone(tz);
        const [y, m, d] = dateStr.split("-").map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        const EN_DAYS = [
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
        ];
        const EN_MONTHS = [
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
        ];
        const dayName = EN_DAYS[dt.getUTCDay()];
        const monthName = EN_MONTHS[dt.getUTCMonth()];
        const tomorrowDt = new Date(dt.getTime() + 86400000);
        const tomorrowDayName = EN_DAYS[tomorrowDt.getUTCDay()];
        const tomorrowMonthName = EN_MONTHS[tomorrowDt.getUTCMonth()];
        const tomorrowIso = tomorrowDt.toISOString().slice(0, 10);
        const clock = getWallClockContext(clinic, "en");
        const dateBanner = [
            "",
            "==== Current Time in Egypt & Clinic Operational Status ====",
            `• Local clinic wall clock time: ${clock.nowTime12h} (${clock.periodText})`,
            `• Today is: ${dayName}, ${monthName} ${d}, ${y} (ISO: ${dateStr})`,
            `• Tomorrow is: ${tomorrowDayName}, ${tomorrowMonthName} ${tomorrowDt.getUTCDate()}, ${tomorrowDt.getUTCFullYear()} (ISO: ${tomorrowIso})`,
            `• Current clinic status: ${clock.statusText}`,
            "",
            "Critical Timing & Response Rules:",
            "1. Be aware of clinic local time in Egypt. If it is late night / dawn and the clinic is closed, or if the patient asks for an impossible relative time (e.g. 'after two hours' during the middle of the night), clearly inform them that the clinic is closed now and offer morning/evening slots during normal operating hours. Do NOT ask for their name for an impossible night time!",
            "2. Never assume or force a random unrequested slot. Only trigger action: 'book-something' when the patient agrees to an available opening within business hours and provides their name.",
            `3. When booking for tomorrow, the slot start_at must begin with ${tomorrowIso}. Do not use today's date (${dateStr})!`,
            "",
        ].join("\n");
        const clinicSpecificGreeting = [
            "",
            "==== Official Clinic Greeting ====",
            `• Official clinic name: "${clinic.name}"`,
            `• Match greetings warmly (Good morning, Good evening, Hello) and always include the clinic name: "... at ${clinic.name}".`,
            `• Do NOT say "welcome to our clinic" without stating the official name "${clinic.name}".`,
            "",
        ].join("\n");
        const facts = renderClinicFacts(clinic, "en");
        const parts = [basePrompt, clinicSpecificGreeting, dateBanner, facts];
        parts.push(renderDoctorMenu(clinic, "en"));
        if (slots !== undefined)
            parts.push(renderAvailableSlots(slots, "en", clinic));
        if (ragContext)
            parts.push(ragContext);
        return parts.join("\n");
    }
    // Arabic
    const basePrompt = SYSTEM_PROMPT_AR.replaceAll("[اسم العيادة]", clinic.name);
    const tz = clinic.tz || "Africa/Cairo";
    const dateStr = todayInZone(tz);
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const AR_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
    const AR_MONTHS = [
        "يناير",
        "فبراير",
        "مارس",
        "أبريل",
        "مايو",
        "يونيو",
        "يوليو",
        "أغسطس",
        "سبتمبر",
        "أكتوبر",
        "نوفمبر",
        "ديسمبر",
    ];
    const dayName = AR_DAYS[dt.getUTCDay()];
    const monthName = AR_MONTHS[dt.getUTCMonth()];
    const tomorrowDt = new Date(dt.getTime() + 86400000);
    const tomorrowDayName = AR_DAYS[tomorrowDt.getUTCDay()];
    const tomorrowMonthName = AR_MONTHS[tomorrowDt.getUTCMonth()];
    const tomorrowIso = tomorrowDt.toISOString().slice(0, 10);
    const clock = getWallClockContext(clinic, "ar");
    const dateBanner = [
        "",
        "==== التوقيت الفعلي الآن في مصر وحالة العيادة الحالية ====",
        `• الساعة الآن بالضبط في مصر: ${clock.nowTime12h} (${clock.periodText})`,
        `• اليوم هو: ${dayName} ${d} ${monthName} ${y} (تاريخ اليوم بالـ ISO: ${dateStr})`,
        `• غداً هو: ${tomorrowDayName} ${tomorrowDt.getUTCDate()} ${tomorrowMonthName} ${tomorrowDt.getUTCFullYear()} (تاريخ غداً بالـ ISO: ${tomorrowIso})`,
        `• حالة العيادة في هذه اللحظة: ${clock.statusText}`,
        "",
        "تنبيهات حاسمة للتوقيت والذكاء في الرد:",
        "1. اعرف الوقت الحالي في مصر جيداً. إذا كان الوقت ليلاً أو فجراً والعيادة مغلقة، أو طلب المريض وقتاً نسبياً (مثل «بعد ساعتين»)، احسب الوقت بالنسبة للساعة الحالية. إذا كان خارج ساعات العمل، وضح فوراً أن العيادة مغلقة في هذا الوقت واقترح عليه المواعيد أثناء فترات العمل الرسمية. لا تسأله عن اسمه لحجز موعد في الفجر!",
        "2. ممنوع منعاً باتاً اختراع أو فرض موعد عشوائي من نفسك لم يطلبه المريض صراحة (مثل فرض 12:00 ظهراً)! لا تستخدم action: 'book-something' إلا إذا وافق المريض صراحة على موعد متاح ومحدد ضمن ساعات العمل.",
        `3. عند الحجز لـ "غداً" أو "بكره"، يجب أن يبدأ تاريخ الـ slot بـ ${tomorrowIso} حصراً ولا تستخدم تاريخ اليوم (${dateStr})!`,
        "",
    ].join("\n");
    const clinicSpecificGreeting = [
        "",
        "==== تنبيه إلزامي للترحيب واسم العيادة ====",
        `• اسم العيادة الرسمي الذي يجب ذكره دائماً في الترحيب: "${clinic.name}"`,
        `• رد التحية بذكاء وبالمثل تماماً واذكر اسم العيادة: «... في ${clinic.name}» — لكن فقط لو كانت رسالة المريض الحالية نفسها تحية (السلام عليكم، صباح الخير، مساء الخير). أي رسالة مش تحية زي «عامل ايه» ممنوع ترد عليها بـ«وعليكم السلام».`,
        `• التحية مرة واحدة في المحادثة: لو سجل المحادثة فيه ترحيب سابق منك، ابدأ بالإجابة على رسالة المريض من غير ترحيب جديد ومن غير تكرار اسم العيادة.`,
        `• ممنوع منعاً باتاً قول "أهلاً بك في عيادتنا" بدون ذكر اسم العيادة "${clinic.name}" صراحة.`,
        "",
    ].join("\n");
    const facts = renderClinicFacts(clinic, "ar");
    const parts = [basePrompt, clinicSpecificGreeting, dateBanner, facts];
    parts.push(renderDoctorMenu(clinic, "ar"));
    if (slots !== undefined)
        parts.push(renderAvailableSlots(slots, "ar", clinic));
    if (ragContext)
        parts.push(ragContext);
    return parts.join("\n");
}
/**
 * Redact PII before the LLM sees it (constitution I, FR-017). Phone numbers and
 * emails become placeholders; regexes are length-bounded to stay ReDoS-safe.
 */
export function redactPii(text) {
    // +2010xxxxxxxx / 20xxxxxxxxx / local 01xxxxxxxxx — bounded digit runs.
    const phone = /\+?\d[\d\s()-]{7,14}\b/g;
    const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
    return text.replace(phone, "[PHONE]").replace(email, "[EMAIL]");
}
/** Cap the conversation context to the last `LLM_MAX_MESSAGES` messages. */
export function capMessages(messages) {
    return messages.slice(-LLM_MAX_MESSAGES);
}
/**
 * Build the exact request body from a (capped, redacted) conversation. When `clinic` is
 * given, its real facts are injected into the system prompt so the bot answers
 * address/phone/hours/prices/services from the DB instead of hallucinating.
 * Optional `ragContext` adds clinic-scoped KB chunks (T026/T029).
 */
/**
 * Prompt rendering must never take the engine down: a malformed clinic row (an imported
 * price list, a hand-edited JSON column) degrades to a minimal prompt instead of a crash.
 */
function safeSystemPrompt(clinic, slots, ragContext, lang) {
    try {
        return buildSystemPrompt(clinic, slots, ragContext, lang);
    }
    catch (err) {
        logger.warn({ err }, "prompt build failed — using the minimal prompt");
        return lang === "en"
            ? "You are a clinic receptionist. Reply briefly in English using only the facts you were given. Never invent a doctor, a price, or a time."
            : "أنت موظف استقبال في عيادة. رد باختصار بالعربي من الحقائق المتاحة فقط، وممنوع تخترع دكتور أو سعر أو ميعاد.";
    }
}
export function buildRequestBody(messages, clinic, slots, ragContext, lang = "ar") {
    const maxTokens = Math.max(LLM_MIN_COMPLETION_TOKENS, LLM_MAX_TOKENS);
    return {
        model: LLM_MODEL,
        messages: [
            { role: "system", content: safeSystemPrompt(clinic, slots, ragContext, lang) },
            ...capMessages(messages),
        ],
        temperature: LLM_TEMPERATURE,
        max_tokens: maxTokens,
        // LLM provider (our only LLM backend) streams by DEFAULT — it returns `text/event-stream`
        // chunks unless `stream:false` is explicit, and askLLM() only parses a single
        // non-streaming JSON completion. Pin it off (verified 2026-08-09: SSE→fallback, JSON→reply).
        stream: false,
        response_format: { type: "json_object" },
        // Only the gpt-oss family takes this; other providers reject unknown fields.
        ...(LLM_MODEL.includes("gpt-oss") ? { reasoning_effort: LLM_REASONING_EFFORT } : {}),
    };
}
export function extractAndParseJson(content) {
    let text = content.trim();
    // Strip markdown code fences if present (```json ... ``` or ``` ...)
    if (text.startsWith("```")) {
        text = text
            .replace(/^```(?:json)?\s*/i, "")
            .replace(/\s*```$/, "")
            .trim();
    }
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        text = text.slice(firstBrace, lastBrace + 1);
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch (initialErr) {
        // Attempt minor fixes: missing commas between lines, dangling commas, or incomplete numbers
        const fixed = text
            .replace(/:\s*0\.\s*([,\n}])/g, ": 0.0$1")
            .replace(/"\s*\n\s*"/g, '",\n"')
            .replace(/(\d+|true|false|null)\s*\n\s*"/g, '$1,\n"');
        try {
            parsed = JSON.parse(fixed);
        }
        catch {
            // Regex extraction fallback: pull the Arabic reply, action, and patient_name if present
            const replyMatch = content.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            const actionMatch = content.match(/"action"\s*:\s*"([^"]+)"/);
            const intentMatch = content.match(/"intent"\s*:\s*"([^"]+)"/);
            const patientMatch = content.match(/"patient_name"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            if (replyMatch) {
                let unescapedReply = replyMatch[1];
                try {
                    unescapedReply = JSON.parse(`"${replyMatch[1]}"`);
                }
                catch {
                    // keep as is
                }
                let unescapedPatient = patientMatch ? patientMatch[1] : null;
                if (unescapedPatient) {
                    try {
                        unescapedPatient = JSON.parse(`"${unescapedPatient}"`);
                    }
                    catch {
                        // keep
                    }
                }
                parsed = {
                    intent: intentMatch ? intentMatch[1] : "other",
                    confidence: 0.95,
                    action: actionMatch ? actionMatch[1] : "reply",
                    patient_name: unescapedPatient,
                    reply: unescapedReply,
                    slot: null,
                    reason: null,
                };
            }
            else {
                throw initialErr;
            }
        }
    }
    // Normalize parsed payload for schema compliance
    if (parsed && typeof parsed === "object") {
        if (typeof parsed.action === "string") {
            const a = parsed.action.toLowerCase().trim().replace(/_/g, "-");
            if (a.includes("book"))
                parsed.action = "book-something";
            else if (a.includes("cancel"))
                parsed.action = "cancel-booking";
            else if (a.includes("reschedule") || a.includes("modify"))
                parsed.action = "reschedule-booking";
            else if (a.includes("escalate") || a.includes("human"))
                parsed.action = "escalate";
            else
                parsed.action = "reply";
        }
        else {
            parsed.action = "reply";
        }
        if (parsed.confidence !== undefined) {
            parsed.confidence =
                typeof parsed.confidence === "number"
                    ? parsed.confidence
                    : parseFloat(parsed.confidence) || 0.95;
        }
        else {
            parsed.confidence = 0.95;
        }
        if (!parsed.reply && parsed.response) {
            parsed.reply = parsed.response;
        }
        if (!parsed.reply && parsed.message) {
            parsed.reply = parsed.message;
        }
        // No usable reply text: fail the parse instead of inventing a greeting. A greeting
        // dropped into the middle of a booking conversation loses everything the patient just
        // said, so the caller re-asks for JSON, then tries the fallback model, then escalates.
        // Degenerate output (runs of literal \\uXXXX escapes or one character repeated) must never
        // reach a patient; treat it like a failed parse so the retry / fallback path runs.
        if (typeof parsed.reply === "string" && (/(?:\\u[0-9a-fA-F]{1,4}){3,}/.test(parsed.reply) || /(.)\1{14,}/u.test(parsed.reply))) {
            throw new Error("model output was degenerate");
        }
        if (!parsed.reply) {
            throw new Error("model output had no reply text");
        }
        // Safety Net: Strip any robotic wall of times dumped in parentheses or brackets e.g. (10:00، 10:30، 11:00...)
        if (typeof parsed.reply === "string") {
            parsed.reply = parsed.reply
                .replace(/\s*[\(\[](?:\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:صباحاً|مساءً|ص|م|am|pm)?\s*[،,]\s*){2,}\d{1,2}:\d{2}(?::\d{2})?\s*(?:صباحاً|مساءً|ص|م|am|pm)?\s*[\)\]]/gi, "")
                .replace(/\s{2,}/g, " ")
                .trim();
        }
        if (!parsed.intent)
            parsed.intent = "book";
    }
    return parsed;
}
/**
 * Honesty guard (constitution II / FR-014): a reply may only tell the patient their
 * appointment is booked when the engine itself is about to create it — i.e. the model
 * chose action `book-something` AND supplied a slot. Small models occasionally write
 * "تم تأكيد حجزك" while still asking a question; that sentence must never reach a
 * patient, because the clinic would then have a booking nobody made.
 */
const BOOKING_CLAIM_AR = /(?:تم|اتم)\s*(?:تأكيد|تاكيد)?\s*(?:حجز|الحجز)|حجزت\s*لك|حجزك\s*(?:تم|اتأكد|اتاكد)|(?:تم|اتم)\s*حجز\s*موعدك|موعدك\s*محجوز/i;
const BOOKING_CLAIM_EN = /\b(?:(?:you(?:'re| are)|you(?:'ve| have) been|(?:i(?:'ve| have)|we(?:'ve| have))) (?:now |all )?(?:booked|scheduled|confirmed)|(?:appointment|booking|visit) (?:is|has been|was) (?:now )?(?:booked|confirmed|scheduled|set)|booking (?:is )?confirmed|appointment (?:is )?confirmed|your appointment is set)\b/i;
/** True when the text tells the patient a booking happened (used by the engine's write check). */
export function claimsBooking(text, lang = "ar") {
    if (!text)
        return false;
    return lang === "en" ? BOOKING_CLAIM_EN.test(text) : BOOKING_CLAIM_AR.test(text) || BOOKING_CLAIM_EN.test(text);
}
export function enforceNoFalseBooking(reply, lang = "ar") {
    const hasRealBooking = reply.action === "book-something" && Boolean(reply.slot);
    if (hasRealBooking || !reply.reply)
        return reply;
    const claims = lang === "en" ? BOOKING_CLAIM_EN.test(reply.reply) : BOOKING_CLAIM_AR.test(reply.reply);
    if (!claims)
        return reply;
    logger.warn({ action: reply.action, replyLength: reply.reply?.length ?? 0 }, "llm: stripped a booking claim with no booking");
    return {
        ...reply,
        action: "reply",
        slot: null,
        reply: lang === "en"
            ? "I still need you to pick one specific time from the available slots so I can confirm the booking for you."
            : "لسه محتاج تحدد الساعة اللي تناسبك من المواعيد المتاحة، وبعدها أأكد الحجز فوراً.",
    };
}
/**
 * Call LLM provider once per turn. Never throws for upstream failures — it returns an
 * escalated fallback instead (customer always sees a clean Arabic message).
 */
/**
 * Token usage the provider reported for the last successful call, and clears it (per-clinic cost
 * visibility, 2026-12-09). The engine records it against the clinic so an owner can see what their
 * clinic costs; it is never used to make a decision about a patient's turn.
 */
let lastUsage = null;
export function takeLastLlmUsage() {
    const u = lastUsage;
    lastUsage = null;
    return u;
}
/**
 * A time the engine knows is taken must be reported as taken (2026-12-11): the model followed the
 * "offer the nearest alternatives" half of the instruction and dropped the "unavailable" half, so
 * the patient's own time vanished into a bare morning list. Deterministic, like the name guard:
 * the clause is inserted into the finished reply instead of asking the model again.
 */
/** A bare acknowledgement, nothing else: «تمام»، «ماشي»، «شكراً» (2026-12-11). */
export function isBareAcknowledgement(text) {
    const t = String(text ?? "").replace(/[\u064B-\u0652]/g, "").replace(/[.!،,\s]+/g, " ").trim();
    return /^(?:تمام|تمم|ماشي|ماشى|اوكي|أوكي|حاضر|شكرا|شكراً|تسلم|تسلمي|خلاص|ok|okay|thanks|thank you)$/i.test(t);
}
/**
 * A thread with a confirmed appointment must not be contradicted by the reply (2026-12-11 live):
 * after a successful booking, «تمام» produced «أحجزلك 10:00 مساءً؟» (a time nobody offered, in a
 * plain reply the slot guard never sees) and «انت مش حجزتلي؟» produced a denial of a row that
 * exists. Both are repaired here, deterministically, from the row itself.
 */
export function guardBookedThread(reply, patientText, appointment) {
    const text = String(reply ?? "").trim();
    if (!appointment)
        return text;
    const asked = String(patientText ?? "");
    const asksIfBooked = /(مش حجزت|حجزت لي|حجزتلي|فيه حجز|عندي حجز|هل حجزت|حجزت ولا|اتحجز|تم الحجز)/i.test(asked);
    if (asksIfBooked) {
        return `موعدك محفوظ عندنا: ${appointment.label}. تحب نساعدك في حاجة تانية؟`;
    }
    const denies = /(لسه ماحجزتش|لسه محجزتش|مفيش حجز|ماحجزتش لك|لم يتم الحجز|لسه ما حجزتش)/i.test(text);
    if (denies) {
        return `موعدك محفوظ عندنا: ${appointment.label}. تحب نساعدك في حاجة تانية؟`;
    }
    // A plain reply must not propose a different clock time when a booking already exists.
    const times = text.match(/\d{1,2}:\d{2}/g) ?? [];
    const [H, M] = String(appointment.hhmm).split(":");
    const h24 = Number(H);
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    const allowed = new Set([appointment.hhmm, `${h12}:${M}`, `${String(h12).padStart(2, "0")}:${M}`]);
    if (times.length > 0 && !times.some((t2) => allowed.has(t2))) {
        return `تمام، موعدك محفوظ: ${appointment.label}. تحب نساعدك في حاجة تانية؟`;
    }
    return text;
}
/**
 * A greeting gets a greeting (2026-12-11, his note): «السلام عليكم» was answered with the greeting
 * plus "the clinic is closed today", which nobody asked for and reads as tactless. On a greeting-only
 * turn the reply carries no hours, no closure, no availability and no price; the patient's real
 * question comes next.
 */
export function stripUnsolicitedClinicFacts(reply, patientText) {
    const text = String(reply ?? "").trim();
    const said = String(patientText ?? "").trim();
    if (!text || !said)
        return text;
    const bare = said
        .replace(/[\u064B-\u0652]/g, "")
        .replace(/[.!؟?،,\s]+/g, " ")
        .trim();
    const greetingOnly = /^(?:السلام عليكم(?: ورحمة الله وبركاته)?|سلام عليكم|صباح الخير|صباح النور|مساء الخير|مساء النور|اهلا|أهلا|اهلا وسهلا|أهلا وسهلا|مرحبا|هاي|هلا|hello|hi|hey)$/i.test(bare);
    if (!greetingOnly)
        return text;
    // ASCII "?" is a sentence end too (2026-12-12): without it the English greeting was one segment,
    // so "How can I help you today? Would you like to book an appointment?" counted as a clinic fact
    // and the patient got a bare "Hello, welcome to the clinic." with no question at all.
    const parts = text.split(/(?<=[.!؟?])\s+/).filter((p2) => p2.trim());
    const clinicFact = /(مقفول|مغلق|إجازة|اجازة|ساعات|مواعيد|بنفتح|بنقفل|نفتح|نقفل|من\s*\d|لحد|لـ\s*\d|جنيه|متاح|شغالين|شغالة|كشف|حجز|موعد|ميعاد|closed|hours|open|price|book)/i;
    const kept = parts.filter((seg) => !clinicFact.test(seg));
    if (kept.length === parts.length)
        return text;
    const out = kept.join(" ").trim();
    return out || "وعليكم السلام، أهلاً بيك. تحت أمرك في أي استفسار.";
}
/**
 * A reply may not claim a history that is not there (2026-12-11): a fresh thread was answered
 * «عشان سألتك قبل كده، سيبك من ده...» when nothing had been asked, and «سيبك من ده» is dismissive.
 * The claim is removed when no earlier bot line ever asked a question.
 */
export function stripClaimedHistory(reply, recent = []) {
    let text = String(reply ?? "").trim();
    if (!text)
        return text;
    const msgs = recent ?? [];
    const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
    const priorBot = msgs.slice(0, lastUserIdx >= 0 ? lastUserIdx : msgs.length).filter((m) => m.role === "assistant");
    const askedBefore = priorBot.some((m) => /[؟?]/.test(m.content));
    // Dismissive register is banned whether or not there was history (2026-12-11): a receptionist
    // never tells a patient to drop it.
    const dismissive = /\s*(?:سيبك من (?:ده|دا|كده|كدة)|خلاص بلاش|بلاش منها|ماله|مالها)\s*[،,]?/g;
    if (askedBefore) {
        const cleaned = text.replace(dismissive, " ").replace(/\s{2,}/g, " ").trim();
        return cleaned || text;
    }
    text = text
        .replace(/^(?:عشان|علشان|لأن|لان)\s*(?:سألتك|سالتك|سألت|سالت)[^،,]*(?:قبل كده|قبل كدة|قبل ذلك)?\s*[،,]\s*/i, "")
        .replace(/^(?:زي ما قلتلك|زى ما قلتلك|كما ذكرت|زي ما اتفقنا)[^،,]*[،,]\s*/i, "")
        .replace(dismissive, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
    if (!text)
        return String(reply ?? "").trim();
    return /^[a-z\u0600-\u06FF]/i.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}
/**
 * The stock closing «تحب أحجز موعد؟» after every answer (2026-12-11, his note). When the patient
 * asked a factual question (address, hours, price, how are you, thanks), a booking question bolted
 * onto the answer is the salesy pattern he called out. Removed deterministically, and only when the
 * message was factual: a reply that is itself a booking step keeps its question.
 */
/**
 * Does this reply offer a clock time to this patient? The time and the offer must sit in the SAME
 * sentence: a factual «العيادة بتفتح الساعة 9:00 صباحاً» followed by a booking nudge is not an offer
 * (2026-12-12).
 */
function offersATime(text) {
    const timeRe = /(?:(?:الساعة\s*)?\d{1,2}\s*[:٫.]\s*\d{2}|الساعة\s*\d{1,2}\s*(?:صباح|صباحاً|مساء|مساءً|ظهر|ظهراً|عصر|بالليل)|\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b)/i;
    // Two or more clock times in one reply is a slot list, which is also a booking step: the English
    // "the earliest openings are 9:00, 9:20 and 9:40" lost its "which one?" question (2026-12-12).
    if (!timeRe.test(text))
        return false;
    const offerVerb = 
    // "The nearest opening is 9:00 AM" is an offer too (2026-12-13): without its phrase the reply
    // looked like a bare statement and the "Shall I book it for you?" question was cut, so the
    // patient was told a time and left with nothing to answer.
    /(هحجزلك|أحجزلك|احجزلك|هحجز|أحجز|احجز|هثبت|أثبت|اثبت|هحطلك|nearest opening|next opening|earliest opening|أقرب ميعاد|أقرب موعد|I(?:'| a)?ll book|I will book|book you|I(?:'| a)?ll put you|reserve you)/i;
    return splitReplySentences(text).some((seg) => timeRe.test(seg) && offerVerb.test(seg));
}
export function stripTrailingBookingAsk(reply, patientText, action = "reply", recent = [], inBookingFlow = false) {
    const text = String(reply ?? "").trim();
    if (!text || action !== "reply")
        return text;
    void recent;
    // Only a real booking turn keeps the question: the flow's own next step, or this patient message
    // asking to book. The old test looked at every user line in the thread, so one booking word from
    // yesterday kept the salesy line alive on a bare «Hi» (2026-12-12, the verifier's finding).
    if (inBookingFlow)
        return text;
    if (/(احجز|أحجز|احجزي|أحجزي|احجزلي|احجزلك|حجزت|ألغي|الغي|أغير|اغير|book)/i.test(String(patientText ?? "")))
        return text;
    // A reply that offers a specific time IS the booking step, whatever the state says (2026-12-12):
    // «هحجزلك السبت 12 ديسمبر الساعة 9:00 صباحاً. تحب أأكد الحجز؟» was cut to the first sentence, and
    // the patient could not tell whether the appointment existed or was only being offered.
    if (offersATime(text))
        return text;
    // Drop trailing segments that nudge towards booking, keeping the answer itself. ASCII "?" and
    // "!" are sentence ends too: without them an English reply was one segment, the nudge test saw a
    // question mark inside it, and the whole answer was popped (2026-12-12).
    // Sentence ends only: a comma split left «ولو تحب أحجزلك موعد…» as a mid-text part, so the
    // trailing-booking guard never saw it as the last sentence (2026-12-12 live: an insurance answer
    // ended with a booking offer).
    const parts = text.split(/(?<=[.!؟?])\s+/).filter((p2) => p2.trim());
    const isNudge = (seg) => /(حجز|ميعاد|موعد|book)/i.test(seg) &&
        (/(لو محتاج|لو محتاجة|لو حبيت|لو حبيتي|عرفني|عرفيني|تحب|تحبي|تقدر|تقدري|أقدر|اقدر|هل تحب|shall i|would you like)/i.test(seg) || /[؟?]/.test(seg));
    while (parts.length > 1 && isNudge(parts[parts.length - 1]))
        parts.pop();
    // A nudge can also be the last clause of the only sentence, after a comma: «الحمد لله تمام، أقدر
    // أساعدك بحاجة في حجز المواعيد؟» (2026-12-12). Trim that clause without splitting the whole
    // reply on commas, which used to hide a nudge sentence in the middle of the list.
    if (parts.length >= 1) {
        const lastIdx = parts.length - 1;
        const clauses = parts[lastIdx].split(/(?<=،)\s+/).filter((c) => c.trim());
        while (clauses.length > 1 && isNudge(clauses[clauses.length - 1]))
            clauses.pop();
        parts[lastIdx] = clauses.join(" ");
    }
    const kept = parts.join(" ").trim().replace(/[،,\s]+$/, "");
    if (!kept)
        return text;
    return /[.؟?!]$/.test(kept) ? kept : `${kept}.`;
}
/**
 * A price the patient did not ask for is not spoken (2026-12-11, his note): answering a symptom
 * with «احجز كشف بـ200 جنيه» reads as selling. Applies to plain replies only; a booking
 * confirmation keeps its price because the patient is checking what they agreed to.
 */
export function stripUnaskedPrice(reply, patientText, action) {
    const text = String(reply ?? "").trim();
    if (!text || action !== "reply")
        return text;
    const asked = /بكام|بكم|كام|سعر|أسعار|اسعار|تكلفة|price|cost|how much/i.test(String(patientText ?? ""));
    if (asked)
        return text;
    if (!/جنيه|ج\.م|egp|جنيهات/i.test(text))
        return text;
    const kept = text
        .split(/(?<=[.!؟])\s+/)
        .filter((sentence) => !/جنيه|ج\.م|egp|جنيهات/i.test(sentence))
        .join(" ")
        .trim();
    return kept || text;
}
/**
 * A dangling doctor name is not a question (2026-12-11 adversarial pass): the greeting came out as
 * «وعليكم السلام، أهلاً بيك في عيادة النور. سامي؟» — the model started a sentence it never
 * finished, and the patient read a stray name with a question mark. Drop the fragment.
 */
/**
 * Split a reply into sentences without breaking on the «د.» abbreviation (2026-12-11): a naive
 * split on ". " cut «مع د. سامي» in half, which made every sentence-level guard blind to the rest
 * of that sentence.
 */
function splitReplySentences(text) {
    const out = [];
    let buf = "";
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        buf += ch;
        if (/[.!؟?!]/.test(ch) && /\s/.test(text[i + 1] ?? "")) {
            if (ch === "." && /(^|\s)د$/.test(buf.slice(0, -1).trimEnd()))
                continue;
            if (buf.trim())
                out.push(buf.trim());
            buf = "";
        }
    }
    if (buf.trim())
        out.push(buf.trim());
    return out;
}
export function stripDanglingName(reply, doctorNames = []) {
    const text = String(reply ?? "").trim();
    if (!text)
        return text;
    const names = doctorNames
        .map((n) => String(n ?? "").replace(/^د\.?\s*/, "").trim())
        .filter((n) => n.length > 2);
    const parts = splitReplySentences(text).filter((x) => x.trim());
    const isFragment = (seg) => {
        const core = seg.trim().replace(/[؟?!.،]+$/, "").replace(/^د\.?\s*/, "").trim();
        if (!core)
            return true;
        if (names.some((n) => core === n))
            return true;
        return false;
    };
    while (parts.length > 1 && isFragment(parts[parts.length - 1]))
        parts.pop();
    const kept = parts.join(" ").trim();
    return kept || text;
}
/**
 * The bot never asks for a phone number (2026-12-11 adversarial pass): a booking turn asked for
 * «اسمك الكريم ورقم الموبايل» although the conversation is already on the patient's number.
 */
export function stripPhoneNumberAsk(reply) {
    return String(reply ?? "")
        .replace(/\s*ورقم\s+(?:ال)?(?:موبايل|موبيل|تليفون|هاتف)\S*/g, "")
        .replace(/\s*و\s*(?:رقم\s+)?(?:ال)?(?:موبايل|موبيل|تليفون|هاتف)\S*/g, "")
        .replace(/\s*(?:and|&)\s*(?:your\s+)?(?:phone|mobile)\s*(?:number)?/gi, "");
}
/** The patient says they did not understand: answer with one plain question, not a re-explanation. */
export function isConfusedPatient(text) {
    const t = String(text ?? "").replace(/[\u064B-\u0652]/g, "").replace(/[.!،,\s]+/g, " ").trim();
    return /^(?:مش فاهم|مش فاهمه|مش فاهمة|مش فاهمه حاجه|مش فاهم حاجه|مش واضح|مش واضحه|مش فاهمني|i dont understand|i don't understand|i do not understand|not clear)$/i.test(t);
}
/**
 * The name is asked once, and only when there is a time to put it on (2026-12-11 adversarial pass):
 * a turn that was still listing slots also asked «ومن فضلك ما اسمك الكريم لتأكيد الحجز؟», so the
 * patient had to answer two questions in one message and the second one was premature.
 */
/**
 * A patient who narrows («الصبح» after «بكرة») must not get the same list and the same question back
 * word for word (2026-12-12 live pass): it is the moment a patient decides the bot is not listening.
 * When the new reply repeats the previous offer, it is replaced by one concrete time and a yes/no.
 */
export function stripPrematureNameAsk(reply, hasProposedSlot) {
    const text = String(reply ?? "").trim();
    if (!text || hasProposedSlot)
        return text;
    const parts = splitReplySentences(text).filter((x) => x.trim());
    const asksName = (seg) => /(اسمك|اسم حضرتك|your name)/i.test(seg);
    const without = parts.filter((seg) => !asksName(seg));
    if (without.length === 0 || without.length === parts.length)
        return text;
    const kept = without.join(" ").trim();
    return /[.؟!]$/.test(kept) ? kept : `${kept}.`;
}
/** A patient who is complaining is not a patient who asked to book (2026-12-11 adversarial pass). */
export function isComplaint(text) {
    return /(مستني|مستنية|محدش رد|محدش بيرد|محدش عبرني|اتأخرتوا|اتاخرتوا|مش راضي|مش راضية|زهقت|حرام عليكوا|بتتأخروا|بتتاخروا|nobody answered|waiting since|no one replied)/i.test(String(text ?? ""));
}
/** Drop a booking offer from a reply, keeping whatever the patient actually needed to read. */
export function stripBookingOffer(reply) {
    const text = String(reply ?? "").trim();
    if (!text)
        return text;
    const parts = splitReplySentences(text).filter((x) => x.trim());
    const isOffer = (seg) => /(حجز|موعد|ميعاد|book|appointment)/i.test(seg) &&
        /(تحب|تحبي|عايز|عايزة|would you like|shall i|want me)/i.test(seg);
    const kept = parts.filter((seg) => !isOffer(seg));
    if (kept.length === 0)
        return text;
    const joined = kept.join(" ").trim();
    return /[.؟!]$/.test(joined) ? joined : `${joined}.`;
}
/**
 * The clinic is never described as having nobody who can help (2026-12-15, final acceptance).
 *
 * Live: «عذرًا، لا يوجد أخصائي في العيادة يتخصص في علاج الضرس.» for a molar question at a clinic
 * with a dentist. A patient reads that as "go elsewhere", and it is not the clinic's own claim: the
 * model invented a specialty limit the clinic never stated. The honest answer names the doctors the
 * clinic actually has, with their listed specialties, and offers a visit — never a capability the
 * clinic has not got, and never a refusal of one it has.
 */
const NO_SPECIALIST_AR = /(?:لا يوجد|لا توجد|مفيش|مافيش|ما في)\s*(?:لدينا\s*)?(?:أي\s*)?(?:أخصائي|اخصائي|طبيب|دكتور|متخصص)/u;
const NO_SPECIALIST_EN = /(?:there (?:is|are) no|we (?:don'?t|do not) have (?:a|any)|no)\s+(?:specialist|dentist|doctor|physician)/i;
export function replaceNoSpecialistClaim(reply, doctors, lang = "ar") {
    const text = String(reply ?? "");
    if (!text.trim())
        return text;
    const claimsNone = NO_SPECIALIST_AR.test(text) || NO_SPECIALIST_EN.test(text);
    if (!claimsNone)
        return text;
    const listed = (doctors ?? [])
        .filter((d) => d && d.name)
        .map((d) => (d.specialty ? `${d.name} (${d.specialty})` : String(d.name)));
    if (listed.length === 0)
        return text;
    const who = listed.join(lang === "en" ? ", " : "، ");
    return lang === "en"
        ? `The clinic's doctors are ${who}. Would you like me to book you a check-up so they can take a look?`
        : `العيادة فيها ${who}. تحب أحجزلك كشف وتشوف رأيهم؟`;
}
export function ensureTakenClause(reply, timeLabel, lang = "ar") {
    const text = String(reply ?? "").trim();
    const label = String(timeLabel ?? "").trim();
    if (!text || !label)
        return text;
    if (/محجوز|مش متاح|مش متاحة|غير متاح|اتحجز|محدش|taken|not available|booked/i.test(text))
        return text;
    // The clause is written in the patient's language (2026-12-15): an English patient was answered
    // «الساعة 5:30 PM محجوزة. Wednesday evening the first three openings are…» - two languages in one
    // sentence, which reads as a machine talking to itself.
    return lang === "en" ? `${label} is taken. ${text}` : `الساعة ${label} محجوزة. ${text}`;
}
/**
 * A name the patient never gave must never be spoken to them (2026-12-11 live run: the bot
 * answered «أهلاً بحضرتك يا أستاذة هبة» in a thread where nobody had said a name). The existing
 * guards only check the structured `patient_name` field, which the model left null while writing
 * the name straight into the sentence, so this one reads the sentence.
 */
export function stripUnbackedName(reply, ctx) {
    const said = [ctx.patientName ?? "", ctx.patientText, ...ctx.recent.filter((m) => m.role === "user").map((m) => m.content)]
        .join(" ")
        .replace(/[\u064B-\u0652]/g, "");
    const cleaned = String(reply ?? "").replace(/يا\s+(?:أستاذ|استاذ|أستاذة|استاذة|أستاذه|دكتور|دكتورة|مهندس|مهندسة|حاج|حاجة)\s+([^\s،,.!؟]+)\s*[،,]?\s*/g, (match, name) => {
        const bare = String(name).replace(/[،,.!؟]/g, "");
        // A word the patient typed is not automatically a name: «اسمي ليه» put «ليه» in their
        // message and the model still greeted them with it. A forbidden word is never a name.
        return said.includes(bare) && isValidPatientName(bare) ? match : "";
    });
    return cleaned.replace(/[ \t]{2,}/g, " ").replace(/\s+([،,.!؟])/g, "$1").trim();
}
/** Accept a rewrite only when it cannot smuggle in a name, a number or a repeated closing line. */
export function acceptPolishedReply(draft, candidate, ctx) {
    const text = String(candidate ?? "").trim();
    const base = String(draft ?? "").trim();
    if (!text || !base)
        return base;
    if (text.length < 2 || text.length > 400)
        return base;
    if (/[{}\[\]]/.test(text))
        return base;
    // A name the patient never gave must never appear (2026-12-11: the bot greeted a patient as
    // «أستاذة هبة» in a thread where nobody had said a name).
    const named = text.match(/يا\s+(?:أستاذ|استاذ|أستاذة|استاذة|دكتور|دكتورة|مهندس|مهندسة|أستاذه|حاج|حاجة)\s+([^\s،,.!؟]+)/);
    if (named) {
        const said = [ctx.patientName ?? "", ctx.patientText, ...ctx.recent.filter((m) => m.role === "user").map((m) => m.content)]
            .join(" ")
            .replace(/[\u064B-\u0652]/g, "");
        if (!said.includes(named[1].replace(/[،,.!؟]/g, "")))
            return base;
    }
    // Never introduce a number the decision did not carry: prices, times and slot counts are facts.
    const digitsOf = (v) => (v.match(/\d+/g) ?? []).join(",");
    const candidateDigits = digitsOf(text);
    if (candidateDigits && candidateDigits !== digitsOf(base))
        return base;
    // A time in words is a time (2026-12-11: «عايزة احجز لوالدتي» was answered «الساعة عشرة» when
    // the decision carried no time). The writer may only use a clock reference the decision already
    // had; an offer list in the draft stays legal, a new time does not.
    const timeTokens = (v) => {
        const digits = v.match(/\d{1,2}(?::\d{2})?/g) ?? [];
        const words = v.match(/(?:واحدة|اتنين|اثنين|تلاتة|ثلاثة|اربعة|أربعة|خمسة|ستة|سبعة|تمانية|ثمانية|تسعة|عشرة|حداشر|اتناشر|١٠|١١|١٢|١|٢|٣|٤|٥|٦|٧|٨|٩)(?=\s|$|،|؟|\.|!)/g) ?? [];
        return new Set([...digits, ...words.map((w) => w.trim())]);
    };
    const draftTimes = timeTokens(base);
    for (const token of timeTokens(text))
        if (!draftTimes.has(token))
            return base;
    // One question per message (2026-12-11): the writer ended one reply with a time question and a
    // name question. The writer may not add a question the decision did not ask.
    const questions = (v) => (v.match(/[؟?]/g) ?? []).length;
    if (questions(text) > Math.max(1, questions(base)))
        return base;
    // No fake internal action, no claimed booking in a plain reply.
    if (/تم الحجز|حجزتلك|سجلت الحجز|بلغت الفريق|سجلت شكوى/.test(text) && !/تم الحجز|حجزتلك|سجلت الحجز|بلغت الفريق|سجلت شكوى/.test(base))
        return base;
    // Never repeat the previous bot line word for word.
    const lastAssistant = [...ctx.recent].reverse().find((m) => m.role === "assistant")?.content?.trim() ?? "";
    if (lastAssistant && lastAssistant === text)
        return base;
    return text;
}
const WRITER_STYLE_AR = `أنت موظف استقبال في عيادة، بتكتب رسالة واتساب واحدة قصيرة للمريض. القرار اتاخد خلاص، مهمتك تكتب الجملة بس.
- ارد على سؤال المريض في أول جملة.
- متختمش كل رسالة بسؤال حجز.
- ممنوع تكرر آخر سؤال سألته للمريض.
- استخدم لهجة المريض نفسه وبأسلوب طبيعي قصير.
- فكرة واحدة في الرسالة، سطرين بالكتير.
- ممنوع تذكر اسم العيادة إلا لو ده أول رد في المحادثة.
- ممنوع أي إيموجي أو قوائم أو نقاط أو رموز.
- ممنوع تخترع أي رقم أو سعر أو ميعاد أو اسم مش موجود في المعطيات.
- السعر ممنوع تماماً إلا لو المريض سأل عن السعر بنفسه. ممنوع سعر في رد على عرض أو عنوان أو مواعيد أو سلام أو شكوى.
- ممنوع نصيحة طبية أو تشخيص أو دواء. لو المريض وصف عرض أو سأل سؤال طبي: قول إنك الاستقبال والدكتور هو اللي يرد على ده في الكشف، ورحّب بيه يحجز كشف من غير ضغط ومن غير سعر.
- ممنوع أي أسلوب بيع: ممنوع «احجز الآن»، ممنوع «العرض»، ممنوع استعجال، وممنوع تعيد طلب الحجز لو طلبته قبل كده في نفس المحادثة.
- اتكلم زي موظف استقبال محترم طبيعي، مش زي إعلان.

دي أمثلة للصوت اللي عايزينه، مش قواعد — اتعلم منها النبرة:
«بكام الكشف؟» → «الكشف العام 200 جنيه، والدفع في العيادة.»
«السلام عليكم» → «وعليكم السلام، أهلاً بيك في عيادة النور.»
«عندي وجع في ضرسي» → «ربنا يشفيك. أنا الاستقبال، والدكتور هو اللي يشوف الحالة في الكشف.»
«النهاردة فاتحة؟» → «النهاردة الجمعة إجازة، بنفتح بكرة من 9 الصبح.»
«عايز أغير ميعادي» → «تمام، موعدك الحالي بكرة 6 مساءً. تحب أحوله لإمتى؟»
«شكراً» → «العفو، تحت أمرك.»
اكتب نص الرسالة بس، من غير أي شرح أو علامات تنصيص.`;
const WRITER_STYLE_EN = `You are a clinic receptionist writing one short WhatsApp message. The decision is already made; you only write the sentence.
- Answer the patient's question in the first clause.
- Do not end every message with a booking question.
- Never repeat the question you asked last time.
- Mirror the patient's tone and dialect; keep it short.
- One idea per message, two lines at most.
- Do not repeat the clinic name except in the first greeting.
- No emojis, lists, bullets or symbols.
- Never invent a number, price, time or name that is not in the facts.
Return only the message text.`;
/**
 * Rewrite a decided reply into a natural sentence. Returns the draft on any failure, so the
 * patient always gets an answer.
 */
export async function writePatientReply(input) {
    const draft = String(input.draft ?? "").trim();
    // Off unless the deployment opts in: the writer costs one extra model call per turn.
    if (!draft || process.env.REPLY_WRITER !== "on")
        return draft;
    const base = process.env.LLM_BASE_URL?.trim() || DEFAULT_LLM_BASE || DEFAULTS.base;
    const key = process.env.LLM_API_KEY?.trim();
    if (!base || !key)
        return draft;
    const recent = input.ctx.recent.slice(-6).map((m) => `${m.role === "user" ? "المريض" : "الموظف"}: ${m.content}`).join("\n");
    const body = {
        model: LLM_MODEL,
        stream: false,
        temperature: 0.7,
        max_tokens: 220,
        messages: [
            { role: "system", content: input.lang === "en" ? WRITER_STYLE_EN : WRITER_STYLE_AR },
            {
                role: "user",
                content: [
                    `المعطيات:\n${input.facts.join("\n")}`,
                    `آخر الرسائل:\n${recent}`,
                    `رسالة المريض الآن: ${input.ctx.patientText}`,
                    `الرد المقرر: ${draft}`,
                ].join("\n\n"),
            },
        ],
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(process.env.REPLY_WRITER_TIMEOUT_MS ?? 6000));
    try {
        const res = await fetch(chatCompletionsUrl(base), {
            method: "POST",
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        if (!res.ok) {
            logger.warn({ status: res.status }, "reply-writer: non-2xx, keeping the decided reply");
            return draft;
        }
        const raw = (await res.json());
        const text = String(raw?.choices?.[0]?.message?.content ?? "").replace(/^["'«»\s]+|["'«»\s]+$/g, "");
        const accepted = acceptPolishedReply(draft, text, input.ctx);
        if (accepted === draft && text.trim() && text.trim() !== draft) {
            logger.info({}, "reply-writer: rewrite rejected by the guards, keeping the decided reply");
        }
        return accepted;
    }
    catch (err) {
        logger.warn({ err: err.name }, "reply-writer: failed, keeping the decided reply");
        return draft;
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * Models whose request our own payload made the provider reject (HTTP 400/422), with the time the
 * rejection was seen. A 400 is a bug on our side, not an outage: the patient must not pay for it
 * twice, so the target is skipped for a while and the healthy one serves the turn immediately
 * (2026-12-11 live: gemini-3.5-flash-lite returned 400 on a plain greeting turn, the backup then
 * answered in prose twice and the patient got the glitch line).
 */
const rejectedTargets = new Map();
const REJECTED_TARGET_COOLDOWN_MS = 15 * 60_000;
function targetKey(t) {
    return `${t.provider}:${t.model}`;
}
export function targetRejectedRecently(t, now = Date.now()) {
    const at = rejectedTargets.get(targetKey(t));
    if (!at)
        return false;
    if (now - at >= REJECTED_TARGET_COOLDOWN_MS) {
        rejectedTargets.delete(targetKey(t));
        return false;
    }
    return true;
}
/** Record that a provider rejected our request for this model. */
export function markTargetRejected(t, now = Date.now()) {
    rejectedTargets.set(targetKey(t), now);
}
/** Test seam: forget every recorded rejection. */
export function resetRejectedTargets() {
    rejectedTargets.clear();
}
export async function askLLM(messages, clinic, slots, ragContext, lang = "ar") {
    const base = process.env.LLM_BASE_URL?.trim() || DEFAULT_LLM_BASE || DEFAULTS.base;
    const key = process.env.LLM_API_KEY?.trim();
    if (!base || !key) {
        logger.error({ base: Boolean(base), key: Boolean(key) }, "llm: missing env");
        return escalateReply(lang);
    }
    const primary = { provider: LLM_PROVIDER, base, key, model: LLM_MODEL };
    const groqKey = LLM_PROVIDER === "gemini" ? process.env.LLM_GROQ_FALLBACK_API_KEY?.trim() : undefined;
    // Backup stays off unless this deployment explicitly configures a different provider credential.
    const secondary = groqKey
        ? { provider: "groq", base: PROVIDER_DEFAULTS.groq.base, key: groqKey, model: PROVIDER_DEFAULTS.groq.model }
        : { ...primary, model: DEFAULT_FALLBACK_MODEL };
    const budget = turnBudget.getStore() ?? { deadline: Date.now() + LLM_TURN_BUDGET_MS, attempts: 0 };
    const { deadline } = budget;
    let tokenCapHit = false;
    let proseReasked = false;
    // A completion cut off at max_tokens parses as broken JSON and used to reach the patient as the
    // glitch line. The live night of 2026-12-15 showed the failure concentrated on the booking turns,
    // whose request is ~4k prompt tokens and whose reply JSON is the longest one we ask for. One
    // retry with a doubled completion budget costs a call; a glitch costs the clinic a patient.
    let tokenBoost = 0;
    let lengthRetried = false;
    const waitAttempts = new Map();
    const serverErrorRetries = new Map();
    const tryCall = async (target, maxAttempts) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || budget.attempts >= maxAttempts)
            return null;
        budget.attempts++;
        const modelName = target.model;
        const msgs = messages.map((m) => ({ ...m, content: redactPii(m.content) }));
        const body = buildRequestBody(msgs, clinic, slots, ragContext, lang);
        body.model = modelName;
        if (modelName.includes("gpt-oss")) {
            body.reasoning_effort = LLM_REASONING_EFFORT;
            body.max_tokens = Math.max(400, Number.isFinite(body.max_tokens) ? body.max_tokens : 400);
        }
        else {
            delete body.reasoning_effort;
        }
        if (tokenBoost > 0)
            body.max_tokens = Math.max(body.max_tokens, tokenBoost);
        const controller = new AbortController();
        const primaryCap = boundedInteger(process.env.LLM_PRIMARY_TIMEOUT_MS, 8_000, 1_000, 45_000);
        const timeoutMs = Math.max(1, Math.min(LLM_TIMEOUT_MS, remaining, groqKey && target === primary ? primaryCap : remaining));
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(chatCompletionsUrl(target.base, target.provider), {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${target.key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!res.ok) {
                const errText = await res.text().catch(() => "");
                logger.warn({ provider: target.provider, model: modelName, status: res.status, attempt: budget.attempts, errText: errText.slice(0, 400) }, "llm: non-2xx response");
                // A spent quota or a refused key will not fix itself today: mark it and let the chain move
                // on (2026-12-13). A per-minute rate limit is NOT spend — it is a wait, and marking it spent
                // takes a provider out for the whole day because a patient wrote at the wrong second
                // (2026-12-14, seen live on Groq's 8000 tokens-per-minute cap).
                const rateLimited = /per minute|\(TPM\)|tokens per minute|rate limit|try again in/i.test(errText);
                const spentOrRefused = !rateLimited &&
                    [401, 402, 403, 429].includes(res.status) &&
                    /quota|per day|daily|invalid api key|unauthori[sz]ed|insufficient|credit|billing/i.test(errText);
                if (spentOrRefused) {
                    markProviderSpent(target);
                    logger.warn({ provider: target.provider, model: modelName, status: res.status }, "llm: provider spent for the day — next provider in the chain");
                    return null;
                }
                if (res.status === 400 || res.status === 422) {
                    // Our request, not their outage. Remember it so the next turn does not pay for it again.
                    markTargetRejected(target);
                    logger.error({ provider: target.provider, model: modelName, status: res.status, errText: errText.slice(0, 400) }, "llm: provider rejected our request — target on cooldown, serving from the backup");
                    return null;
                }
                // One retry on a 5xx before anything reaches the patient (2026-12-25, parent: a Gemini 503
                // reached a patient as the glitch line twice in eight calls). A server error is not a rate
                // limit, so it does not wait for Retry-After.
                if (res.status >= 500) {
                    const seen = serverErrorRetries.get(target) ?? 0;
                    if (seen < 1 && budget.attempts < maxAttempts && Date.now() + 400 < deadline) {
                        serverErrorRetries.set(target, seen + 1);
                        logger.info({ provider: target.provider, model: modelName, status: res.status }, "llm: retrying after a server error");
                        await new Promise((r) => setTimeout(r, 400));
                        return tryCall(target, maxAttempts);
                    }
                }
                const transient = res.status === 429 || res.status >= 500;
                if (transient) {
                    const isTokenCap = /tokens per minute|\(TPM\)|"type"\s*:\s*"tokens"/i.test(errText);
                    if (isTokenCap && !groqKey)
                        tokenCapHit = true;
                    const waited = waitAttempts.get(target) ?? 0;
                    const availableWaits = groqKey && target === primary ? 1 : Math.max(1, LLM_RATE_LIMIT_WAITS);
                    const waitMs = retryDelayMs(res, errText, waited, Date.now());
                    // Never retry sooner than Retry-After. If its window exceeds this turn, switch providers.
                    if (waited < availableWaits && budget.attempts < maxAttempts &&
                        waitMs <= Math.min(LLM_RATE_LIMIT_MAX_WAIT_MS, LLM_RETRY_MAX_MS) &&
                        Date.now() + waitMs + (groqKey && target === primary ? 5_000 : 500) < deadline) {
                        clearTimeout(timer);
                        waitAttempts.set(target, waited + 1);
                        logger.info({ provider: target.provider, model: modelName, status: res.status, waitMs, attempt: budget.attempts }, "llm: retrying transient upstream failure");
                        await new Promise((r) => setTimeout(r, waitMs));
                        return tryCall(target, maxAttempts);
                    }
                }
                return null;
            }
            const raw = (await res.json());
            lastUsage = {
                model: modelName,
                promptTokens: Number(raw?.usage?.prompt_tokens ?? 0),
                completionTokens: Number(raw?.usage?.completion_tokens ?? 0),
            };
            const finishReason = String(raw?.choices?.[0]?.finish_reason ?? "");
            // The numbers that decide whether a turn can fit at all: the live night of 2026-12-15 could
            // not be diagnosed from our logs, because neither the request size nor the finish reason was
            // ever written down. One line per attempt answers it next time.
            logger.info({
                provider: target.provider,
                model: modelName,
                promptTokens: lastUsage.promptTokens,
                completionTokens: lastUsage.completionTokens,
                maxTokens: body.max_tokens,
                finishReason,
                attempt: budget.attempts,
            }, "llm: completion");
            if (finishReason === "length") {
                const nextBoost = Math.min(2_000, Math.max(800, Number(body.max_tokens) * 2));
                if (!lengthRetried && budget.attempts < maxAttempts && Date.now() < deadline) {
                    lengthRetried = true;
                    tokenBoost = nextBoost;
                    logger.warn({ model: modelName, completionTokens: lastUsage.completionTokens, maxTokens: body.max_tokens, nextBoost }, "llm: completion cut off at max_tokens — retrying once with a larger budget");
                    clearTimeout(timer);
                    return tryCall(target, maxAttempts);
                }
                logger.warn({ model: modelName, completionTokens: lastUsage.completionTokens }, "llm: still truncated after the larger budget");
            }
            const content = raw?.choices?.[0]?.message?.content;
            if (typeof content !== "string") {
                logger.warn({ model: modelName }, "llm: empty message content");
                return null;
            }
            if (!content.trim()) {
                // An empty body with a 200 status is a provider failure, not an answer. Re-asking
                // costs another call and returns the same nothing, so fail straight to the fallback.
                logger.warn({ model: modelName }, "llm: empty response body");
                return null;
            }
            let parsedJson;
            try {
                parsedJson = extractAndParseJson(content);
            }
            catch (parseErr) {
                logger.warn({ model: modelName, contentLength: content?.length ?? 0, errorType: parseErr.name }, "llm: json parse failed");
                // Some models (gemini flash-lite) occasionally ignore response_format and answer in
                // prose. Prose used to be accepted as a plain reply, but it carries no intent/action,
                // so a booking turn could not advance: the unbacked-promise guard swapped the text for
                // one stock line and the thread repeated that line on every message (2026-12-11 live
                // run). Ask once more for the contract; a model that will not comply twice is a
                // provider failure, and the caller's recovery path keeps the chat truthful and moving.
                const prose = (content ?? "").trim();
                const looksProse = prose.length >= 2 && prose.length <= 1200 && !prose.includes("{");
                if (looksProse && !proseReasked && budget.attempts < maxAttempts && Date.now() < deadline) {
                    proseReasked = true;
                    logger.info({ model: modelName }, "llm: prose reply — re-asking once for the JSON contract");
                    messages = [
                        ...messages,
                        { role: "user", content: "أعد ردك ككائن JSON واحد فقط بنفس الحقول المطلوبة، وبدون أي كلام خارج الـ JSON." },
                    ];
                    return tryCall(target, maxAttempts);
                }
                logger.warn({ model: modelName }, "llm: prose after the re-ask — treating as provider failure");
                return null;
            }
            const parsed = llmReplySchema.safeParse(parsedJson);
            if (!parsed.success) {
                logger.warn({ model: modelName, issueCount: parsed.error.issues.length }, "llm: schema mismatch");
                return null;
            }
            const reply = parsed.data;
            reply.reply = normalizeDigits(reply.reply ?? "").trim();
            if (!reply.reply) {
                // A valid JSON object carrying no words would reach the patient as silence.
                // Treat it as a provider failure so the turn ends in a spoken fallback instead.
                logger.warn({ model: modelName, action: reply.action }, "llm: empty reply text — treating as provider failure");
                return null;
            }
            // The model occasionally invents an apology verb ("بتأسر لحضرتك"); keep the words real.
            reply.reply = reply.reply.replace(/بتأسر\s+لحضرتك/g, "بعتذر لحضرتك");
            if (reply.confidence < LLM_MIN_CONFIDENCE) {
                logger.info({ model: modelName, confidence: reply.confidence }, "llm: low confidence → escalate");
                return { ...reply, action: "escalate" };
            }
            // A patient writing English gets an English reply even when the clinic's prompt language
            // is Arabic, so the English cleanup follows the reply text, not the configured language.
            const looksEnglish = !/[\u0600-\u06FF]/.test(reply.reply ?? "");
            if ((lang === "en" || looksEnglish) && reply.reply) {
                reply.reply = sanitizeEnglishReply(reply.reply);
            }
            return enforceNoFalseBooking(reply, lang);
        }
        catch (err) {
            const aborted = err instanceof Error && err.name === "AbortError";
            if (aborted) {
                logger.warn({ model: modelName, timeoutMs }, "llm: timeout");
            }
            else {
                logger.error({ model: modelName, errorType: err instanceof Error ? err.name : "unknown" }, "llm: request failed");
            }
            // A timeout or a dropped connection is a transient failure like a 5xx, and it used to end the
            // turn on the first try: the live night of 2026-12-15 showed six turns in six reaching the
            // patient as «حصلت مشكلة عندي» while the provider answered a direct call fine. It is retried
            // with backoff here, and the chain then moves to the next provider if there is one.
            const waited = waitAttempts.get(target) ?? 0;
            const waitMs = retryDelayMs(new Response(null, { status: 503 }), "", waited, Date.now());
            if (waited < Math.max(1, LLM_RATE_LIMIT_WAITS) &&
                budget.attempts < maxAttempts &&
                Date.now() + waitMs + 500 < deadline) {
                waitAttempts.set(target, waited + 1);
                logger.info({ provider: target.provider, model: modelName, waitMs, attempt: budget.attempts, aborted }, "llm: retrying after a timeout or a dropped connection");
                await new Promise((r) => setTimeout(r, waitMs));
                return tryCall(target, maxAttempts);
            }
            return null;
        }
        finally {
            clearTimeout(timer);
        }
    };
    const hasBackup = secondary.provider !== primary.provider || secondary.model !== primary.model;
    const primaryMax = hasBackup && budget.attempts < LLM_MAX_ATTEMPTS - 1
        ? Math.min(LLM_MAX_ATTEMPTS - 1, budget.attempts + (groqKey ? 2 : LLM_MAX_ATTEMPTS))
        : LLM_MAX_ATTEMPTS;
    const primaryResult = targetRejectedRecently(primary) || providerSpentToday(primary) ? null : await tryCall(primary, primaryMax);
    if (primaryResult) {
        lastProviderUsed = { provider: primary.provider, model: primary.model, fallback: false };
        return primaryResult;
    }
    // The rest of the configured chain, in order: a provider that is spent for the day is skipped
    // without spending the turn's budget, and the next one answers (2026-12-13).
    for (const target of configuredProviders().slice(1)) {
        if (providerSpentToday(target) || targetRejectedRecently(target) || Date.now() >= deadline)
            continue;
        const result = await tryCall(target, LLM_MAX_ATTEMPTS);
        if (result) {
            lastProviderUsed = { provider: target.provider, model: target.model, fallback: true };
            logger.info({ provider: target.provider, model: target.model, attempt: budget.attempts }, "llm: answered by a fallback provider");
            return result;
        }
    }
    if (hasBackup && !targetRejectedRecently(secondary) && !tokenCapHit && Date.now() < deadline && budget.attempts < LLM_MAX_ATTEMPTS) {
        logger.info({ provider: secondary.provider, model: secondary.model, attempt: budget.attempts + 1 }, "llm: trying backup");
        const secondaryResult = await tryCall(secondary, LLM_MAX_ATTEMPTS);
        if (secondaryResult) {
            lastProviderUsed = { provider: secondary.provider, model: secondary.model, fallback: true };
            return secondaryResult;
        }
    }
    return escalateReply(lang);
}
/**
 * Which part of the day a slot falls in (2026-12-09, adversarial a10).
 *
 * The prompt used to split the day at 13:00 and call everything after it "evening", so a patient who
 * asked for "Thursday evening" was offered 1:00 PM and 1:30 PM as evening times. Live transcript:
 * "Thursday evening the first openings are 1:00 PM, 1:30 PM and 5:00 PM" - every time real, two of
 * them the wrong part of the day. The boundaries here match the ones the reply sanitizer in
 * flows.ts enforces, so the prompt and the guard cannot disagree.
 */
export function slotPeriod(startAt) {
    const h = parseInt(String(startAt ?? "").slice(11, 13), 10);
    if (!Number.isFinite(h) || h < 12)
        return "morning";
    if (h < 17)
        return "afternoon";
    return "evening";
}
