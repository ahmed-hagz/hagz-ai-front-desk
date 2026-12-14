import { stripInventedReason, enforceCancelFlow, doctorChoiceQuestion, needsDoctorChoice } from "./doctorChoice.js";
import {
  autoResumeMinutes,
  clinicCannotBookYet,
  isTransientEscalate,
  noShowAcknowledgement,
  shouldAutoResume,
  transientReply,
  wasGlitchReply,
} from "./handoff.js";
import { ensureConfirmationDetails } from "./confirmation.js";
import { stripUnbackedPromise } from "./promiseGuard.js";
import { dropRepeatedNameRequest } from "./nameGuard.js";
import {
  haggleAsked,
  haggleReply,
  deadEndReply,
  isBareInformationDeadEnd,
  priceQuestionAsked,
  normalizePriceText,
  refersToClinicPhone,
  unpricedReply,
  unpricedReplyGeneric,
  unpricedServiceAsked,
} from "./unpricedService.js";
import { QueueOverflowError, turnQueue } from "./turnQueue.js";
import { transcribeAudio } from "./transcription.js";
import { createInboundLimits, INBOUND_BODY_LIMIT, mediaTooLarge } from "./inboundLimits.js";
import {
  answerOffTopic,
  answerTakenSlotQuestion,
  isFrancoArabic,
  escalateRepeatedComplaint,
  stripFalseCompletionClaim,
  scrubForeignPhones,
  ensureAddressOnLocationQuestion,
  isVagueAgreement,
  isBareYes,
  isFreshBookingIntent,
  normalizeArabicLetters,
  proposeFirstSlot,
  resolveBareYes,
} from "./guards.js";
import { hasOperatorCredential, internalHeaders, requireInternalToken } from "./internalAuth.js";
import { isValidPatientName } from "./nameValidator.js";
/**
 * Engine HTTP server (T023, US1, contracts/wa-events.md).
 *
 * Includes:
 * - Real-time Voice Note Transcription (Whisper STT)
 * - Multi-day & 12h smart doctor booking
 * - Automatic Human Takeover & Clinic Alerts
 * - Comprehensive Clinic Dashboard (Appointments filter, Live Chat viewer, Clinic & Doctor Settings, Excel/CSV Export, and Analytics)
 */
import express from "express";
import { readFileSync } from "node:fs";
import {
  engineReplySchema,
  internalEventSchema,
  messageCreatedSchema,
  type MessageCreated,
  DEFAULT_GATEWAY_URL,
} from "@ai-front-desk/contracts";
import { askLLM, withLlmTurnBudget, formatTime12h, toEnglishClinicName, toEnglishDoctor, toEnglishService, priceFacts, currencyAr, slotPeriod, claimsBooking, takeLastLlmUsage, renderProposedSlotContext, renderOfferedSlotsContext, type LlmReply } from "./llm.js";
import { getDbInstance } from "./db.js";
import { getUsageToday, recordTurn } from "./db/usage.js";
import { logger } from "./logging.js";

/**
 * Is this message nothing but a greeting? Both languages, every spelling a patient actually types
 * (2026-12-13). «سلام» and "good morning" were missing, so they reached the model, which greeted back
 * and asked nothing.
 */
export function isGreetingOnly(text: string): boolean {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  const isOne = (segment: string): boolean => {
    const stripped = normalizeArabicLetters(segment).replace(/[!?.؟، ]+$/, "").trim();
    if (!stripped) return false;
    const ar = /^(?:و?عليكم السلام|السلام عليكم|سلام عليكم)(?: ورحمه? الله(?: وبركاته)?)?$|^(?:اهلا|اهلين|اهلا وسهلا|اهلا بيك|اهلاً بيك|مرحبا|مرحباً|هلا|الو|هاي|ازيك|ازيكم|سلام|سلامو|صباح الخير|صباح النور|صباح الفل|صباحو|مساء الخير|مساء النور|مساء الفل)$/i;
    const en = /^(?:hi|hello|hey|heya|hiya|salam|salaam|morning|evening)(?: there)?[!?. ]*$|^good (?:morning|afternoon|evening|day)[!?. ]*$/i;
    return ar.test(stripped) || en.test(segment.trim());
  };
  const segments = raw.split(/[,،;]+/).map((x) => x.trim()).filter(Boolean);
  return segments.length > 0 && segments.every(isOne);
}

import { operatorMayClaimFirstRun } from "./firstRun.js";
import { journalSkippedTurn, readSkippedTurns } from "./skipJournal.js";
import { Conversation, type ConversationContext } from "./conversation.js";
import {
  listMultiDayAvailableSlots,
  listAvailableSlots,
  dayPlan,
  nowNaiveInZone,
  revalidateSlot,
  canonicalDoctor,
  resolveDoctorName,
  slotGoneReason,
  templateSlots,
} from "./booking.js";
import {
  todayInZone,
  naiveToUtc,
  detectLanguage,
  t,
  type SupportedLanguage,
} from "@ai-front-desk/contracts";

/** Canonical Gateway URL for WhatsApp message dispatch and status proxies */
const GATEWAY_URL =
  (process.env.GATEWAY_URL && process.env.GATEWAY_URL.trim()) || DEFAULT_GATEWAY_URL;

/** Every call to the gateway carries the internal token; the gateway rejects anything else. */
const gwFetch = (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`${GATEWAY_URL}${path}`, {
    ...init,
    headers: { ...((init.headers as Record<string, string>) ?? {}), ...internalHeaders() },
  });
import {
  getClinic,
  getClinicById,
  getClinicBySlug,
  createClinic,
  upsertClinic,
  updateClinic,
  listClinics,
  countClinics,
  type Clinic,
  type ClinicInput,
  type WorkingHours,
  type Doctor,
  type Service,
  type PriceItem,
  type DayKey,
} from "./db/clinic.js";
import {
  listWhatsAppAccounts,
  linkWhatsAppAccount,
  NumberConflictError,
  resolveClinicByPhoneNumberId,
  cloudCredentialsForClinic,
} from "./db/clinicWhatsAppAccount.js";
import {
  createAppointment,
  AppointmentConflictError,
  getActiveAppointmentByPhone,
  updateAppointmentAttendance,
  cancelAppointmentById,
  rescheduleAppointmentById,
  listAppointments,
  sweepOverdueAppointments,
} from "./db/appointment.js";
import { writeAudit } from "./db/auditLog.js";
import { createRemindersForAppointment, cancelRemindersForAppointment } from "./db/reminder.js";
import { healthHandler } from "./health.js";
import { dateLabel, dateLabelWithYear } from "./dateLabel.js";
import { DEFAULT_DOCTOR_AR, DEFAULT_DOCTOR_EN, doctorIdFor } from "./doctors.js";
import { cleanPatientName } from "./patientName.js";
import { clinicServiceNames, needsServiceChoice, resolveService } from "./serviceResolve.js";
import { isLidId, phoneKey } from "./phoneIds.js";
import {
  clearTakeoverHolding,
  getConversationState,
  getConversationStateAnyForm,
  markTakeoverHoldingSent,
  phoneIdForms,
  setHumanTakeover,
  takeoverHoldingSent,
  upsertConversationState,
} from "./db/conversationState.js";
import {
  appointmentTime,
  asksCancelConfirmation,
  asksRescheduleConfirmation,
  closedDayReply,
  isAffirmative,
  isCancelIntent,
  isNegative,
  isRescheduleIntent,
  mentionsClosed,
  namedWeekday,
  namesClockTime,
  parseTargetDate,
  pastIsoYearDay,
  pastReferenceDay,
  sanitizeOfferedTimes,
  requestedPeriod,
} from "./flows.js";
import { judgeProposedSlot } from "./slotOffer.js";
import { guardBookedThread, isBareAcknowledgement, stripDanglingName, stripPhoneNumberAsk, isConfusedPatient, stripPrematureNameAsk, isComplaint, stripBookingOffer, ensureTakenClause, stripClaimedHistory, stripTrailingBookingAsk, stripUnaskedPrice, stripUnbackedName, stripUnsolicitedClinicFacts, writePatientReply } from "./llm.js";
import {
  listKnowledgeBase,
  upsertKnowledgeBaseItem,
  deleteKnowledgeBaseItem,
  matchLocalKnowledge,
  knowledgeContext,
} from "./db/knowledgeBase.js";
import { upsertCustomer, getCustomerAnyForm, getCustomerByPhone, markCustomerErased } from "./db/customer.js";
import {
  createNotification,
  listNotifications,
  unseenCounts,
  markNotificationsSeen,
  logMessage,
  messageStats,
} from "./db/notification.js";
import {
  createUser,
  authenticateUser,
  getUserById,
  listUsersByClinic,
  setUserActive,
  listClinicsForUser,
  hasAnyUser,
} from "./db/user.js";
import { renderDashboardHtml } from "./dashboard.js";
import { revokePortalToken } from "./portalAuth.js";
import { renderLoginPageHtml, renderSelectClinicPageHtml } from "./authPages.js";
import {
  portalAuthMiddleware,
  signPortalToken,
  verifyPortalToken,
  extractToken,
} from "./portalAuth.js";

/**
 * WhatsApp allows 4,096 characters in one message, and a patient pasting a long block (or a
 * voice transcript) would put all of it into the prompt, on every turn of the 8-message window.
 * Groq's free tier is already tight on tokens per minute, so one long message could make every
 * following reply fail. Keep the beginning and the end (the ask is usually at one of them).
 */
const INBOUND_TEXT_LIMIT = 1000;
export function clipInboundText(text: string): string {
  if (text.length <= INBOUND_TEXT_LIMIT) return text;
  const head = text.slice(0, 700);
  const tail = text.slice(-250);
  return `${head} … ${tail}`;
}

/** A stored conversation older than this is not resumed: the flow would be stale (2026-12-11). */
const STALE_SESSION_MS = 30 * 60_000;

/** Notice when media/voice is received */
const TEXT_ONLY_NOTICE =
  "أهلاً بك في العيادة. نعتذر، نستقبل الاستفسارات وطلبات الحجز عبر الرسائل النصية فقط حالياً. يسعدنا كتابة رسالتك لمساعدتك فوراً.";

/**
 * A message the bot cannot open: a photo, a location pin, a contact card, a button reply, a
 * revoked message (2026-12-11). These used to arrive with an empty body and were handed to the
 * model as "answer nothing", which produced a reply to no message at all.
 */
/** A text message that carries no characters at all, only zero-width marks or spaces (2026-12-11). */
const EMPTY_TEXT_NOTICE =
  "وصلتني رسالة فاضية من غير أي كلام. اكتب طلبك وأنا أساعدك على طول.\n\nYour message arrived empty. Type your request and I'll help right away.";

const UNSUPPORTED_MESSAGE_NOTICE =
  "وصلتني رسالة من نوع مش بقدر أفتحه (لوكيشن، جهة اتصال، أو ستيكر). اكتب طلبك في رسالة نصية وأنا أساعدك على طول.\n\nI can't open that kind of message (a location pin, a contact card or a sticker). Type your request and I'll help right away.";

/**
 * Name what actually arrived (2026-12-11, his note): a patient who sent a voice note should not
 * read a menu of four kinds. Bilingual, and honest about what the bot can and cannot do.
 */
/**
 * A photo or a document the bot cannot read, answered the way he asked for (2026-12-11): it
 * arrived, a person from the clinic will look at it, and the patient is never told that nobody
 * will see it.
 */
export function mediaReviewNotice(kind: "image" | "document"): string {
  const what = kind === "image" ? "صورتك" : "ملفك";
  const whatEn = kind === "image" ? "Your picture" : "Your file";
  return `وصلتني ${what}، وفريق العيادة هيشوفها ويرد عليك. لو في حاجة مستعجلة اكتبها هنا.\n\nGot ${whatEn.toLowerCase()}. The clinic team will look at it and get back to you. If something is urgent, type it here.`;
}

export function mediaNotice(kind: string, mime?: string | null): string {
  const m = String(mime ?? "").toLowerCase();
  if (kind === "voice") {
    return "وصلتني رسالة صوتية ومش قادر أسمعها. اكتب طلبك في رسالة نصية وأنا أساعدك على طول.\n\nYour voice note reached me but I can't listen to it. Type your request as text and I'll help right away.";
  }
  if (kind === "image" || m.startsWith("image/")) {
    return "وصلتني صورة ومش قادر أشوفها. اكتب طلبك في رسالة نصية وأنا أساعدك على طول.\n\nYour picture reached me but I can't view it. Type your request as text and I'll help right away.";
  }
  if (m.includes("pdf") || m.includes("document") || m.includes("sheet") || m.includes("word") || kind === "document") {
    return "وصلتني ملف ومش قادر أفتحه. اكتب طلبك في رسالة نصية وأنا أساعدك على طول.\n\nYour file reached me but I can't open it. Type your request as text and I'll help right away.";
  }
  return UNSUPPORTED_MESSAGE_NOTICE;
}

/**
 * In-process conversation sessions map, keyed by `clinicId:phone`. The same phone at two
 * clinics is two different patients: a single phone-keyed map would hand clinic B's patient
 * clinic A's conversation, with clinic A's doctor and pending slot.
 */
const sessions = new Map<string, Conversation>();

/**
 * Test hook: drop every in-memory session, the way a restart does. The conversation must
 * then continue from `conversation_state` alone, or the bot forgets the patient mid-booking.
 */
export function clearSessionsForTest(): void {
  sessions.clear();
}

function sessionKey(clinicId: number, phone: string): string {
  return `${clinicId}:${phone.replace(/@.*$/, "")}`;
}

function getSession(clinicId: number, phone: string): Conversation | undefined {
  const direct = sessions.get(sessionKey(clinicId, phone));
  if (direct) return direct;
  // Legacy rows may still carry a JID suffix.
  const clean = phone.replace(/@.*$/, "");
  for (const [k, v] of sessions.entries()) {
    const [cid, p] = k.split(":", 2);
    if (Number(cid) === clinicId && p.replace(/@.*$/, "") === clean) return v;
  }
  return undefined;
}

function setSession(clinicId: number, phone: string, conv: Conversation): void {
  sessions.set(sessionKey(clinicId, phone), conv);
}

function deleteSession(clinicId: number, phone: string): void {
  sessions.delete(sessionKey(clinicId, phone));
}

/**
 * Self-serve clinic signup. Off by default: the sale shape is source code deployed per clinic,
 * with no billing, email verification or abuse handling, so creating clinics is an operator
 * action. Flipping ALLOW_SELF_SERVE_SIGNUP=true opens POST /api/clinics and
 * POST /api/portal/clinic/onboard for signed-in users.
 */
function selfServeSignupAllowed(): boolean {
  return /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_SELF_SERVE_SIGNUP ?? "").trim());
}

/** The clinic a portal request may touch: the token's clinic wins over a query parameter. */
/**
 * The clinic a request acts on. It comes from the session and nowhere else: an anonymous caller
 * gets 0, which every handler answers as 404, instead of the old fallback to `?clinic_id=` and
 * then to clinic 1 (security review C1). Only a platform admin may name another clinic.
 */
function clinicScope(req: express.Request): number {
  const tokenClinic = req.portalUser?.clinicId;
  if (!tokenClinic) return 0;
  if (req.portalUser?.role === "platform_admin") {
    const asked = Number((req.query?.clinic_id as string) ?? (req.body as any)?.clinic_id);
    if (Number.isFinite(asked) && asked > 0) return asked;
  }
  return tokenClinic;
}

// ── Portal login throttle ────────────────────────────────────────────────────
// The supported shape is one engine process, so an in-process Map is enough; a restart clears it.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const loginFailures = new Map<string, { count: number; resetAt: number }>();

/**
 * Throttle key (review M5): the account, on purpose. Behind the documented proxy every request
 * shares one address, so an ip|email key let anyone lock the owner out from anywhere. Ten wrong
 * passwords in fifteen minutes now stop that account's logins only.
 */
function loginThrottleKey(_req: express.Request, email: string): string {
  return email.toLowerCase().trim();
}

function loginThrottled(key: string): boolean {
  const entry = loginFailures.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    loginFailures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(key: string): void {
  const now = Date.now();
  const entry = loginFailures.get(key);
  if (!entry || now > entry.resetAt) {
    loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

/**
 * Clinics a signed-in user may switch between: their own, or every tenant for the operator.
 * The dashboard switcher used to list every clinic on the platform to every signed-in user.
 */
function visibleClinics(req: express.Request) {
  if (req.portalUser?.role === "platform_admin" || hasOperatorCredential(req)) return listClinics();
  return listClinicsForUser(String(req.portalUser?.email ?? ""));
}

/** Commit a confirmed booking to the DB */
/** A booking on a multi-service clinic with no service resolved (2026-12-11 round 23). */
export class ServiceRequiredError extends Error {
  constructor(public readonly options: string[]) {
    super("a service has to be chosen before the booking is written");
    this.name = "ServiceRequiredError";
  }
}

/**
 * Is the message nothing but a day phrase (2026-12-11 round 23)? «السبت الجاي» and «الجمعة القادمة»
 * passed the name validator while a name was owed, so they were written as the patient's name and
 * the held slot booked on the wrong day. A message that still carries a name of its own — «سارة
 * الجمعة» — is the name, which is round 22's fix and must not be undone.
 */
function dayPhraseOnly(text: string): boolean {
  const t = String(text ?? "");
  const dayWords =
    /الأحد|الاحد|الاثنين|الاتنين|الثلاثاء|التلات|الأربعاء|الاربع|الخميس|الجمعة|الجمعه|السبت|بكرة|بكره|النهاردة|النهارده|الأسبوع|الاسبوع|الجاية|الجايه|القادمة|القادمه|الجاي|القادم|weekday|sunday|monday|tuesday|wednesday|thursday|friday|saturday|next\s+week/gi;
  if (!dayWords.test(t)) return false;
  dayWords.lastIndex = 0;
  const rest = t.replace(dayWords, " ").replace(/[\s،.,!?]+/g, " ").trim();
  // A letter left over is a name («د. بكرة» keeps «د»), even if it is a single letter.
  return !/[\u0621-\u064Aa-zA-Z]/.test(rest);
}

/**
 * A held slot whose end time belongs to another doctor's grid (2026-12-11 round 23). The patient
 * changed doctor while the slot was held and the two keep different appointment lengths, so the
 * write refuses — correctly, it will not mis-book — but the slot was not taken by anyone. This gives
 * that case its own copy and re-offers the new doctor's own times.
 */
function heldSlotLengthReply(
  clinic: Clinic,
  held: { start_at: string; end_at: string },
  doctorName: string | null | undefined,
  lang: "ar" | "en",
): string | null {
  const doctor = canonicalDoctor(clinic, doctorName ?? null) ?? (doctorName || null);
  if (!doctor) return null;
  const day = String(held.start_at).slice(0, 10);
  const grid = templateSlots(clinic, day, doctor);
  const sameStart = grid.find((t2) => t2.start_at === held.start_at);
  if (!sameStart || sameStart.end_at === held.end_at) return null;
  const minutes = (sl: { start_at: string; end_at: string }) =>
    Math.round((Date.parse(`${sl.end_at}Z`) - Date.parse(`${sl.start_at}Z`)) / 60000);
  const wasDoctor =
    (clinic.doctors ?? []).find(
      (d) =>
        d.name !== doctor &&
        templateSlots(clinic, day, d.name).some(
          (t2) => t2.start_at === held.start_at && t2.end_at === held.end_at,
        ),
    )?.name ?? null;
  // Re-offer from the time the patient asked for, forward (2026-12-11 round 24): the list used to
  // start at the beginning of the day, so a patient who asked for 11:00 was shown 9:00, 9:30, 10:00.
  const doctorGrid = listAvailableSlots(day, clinic, doctor);
  const fromAsked = doctorGrid.filter((sl) => sl.start_at >= held.start_at);
  const open = (fromAsked.length ? fromAsked : doctorGrid)
    .slice(0, 3)
    .map((sl) => formatTime12h(sl.start_at, lang));
  const mine = minutes(held);
  const theirs = minutes(sameStart);
  return lang === "en"
    ? `That time was held at ${mine} minutes${wasDoctor ? ` with ${wasDoctor}` : ""}, and ${doctor} keeps ${theirs} minutes, so it does not fit the same slot. Nothing was taken from you — ${doctor} can do ${open.length ? open.join(" or ") : "another day"}. Which one suits you?`
    : `الميعاد ده كان بـ ${mine} دقيقة${wasDoctor ? ` عند ${wasDoctor}` : ""}، و${doctor} المواعيد عنده ${theirs} دقيقة، فمش هينفع بنفس الميعاد. محدش خد ميعادك، ${doctor} عنده ${open.length ? open.join(" أو ") : "يوم تاني"}. تحب أنهي واحد؟`;
}

/** Is the message nothing but a clock time (2026-12-11 round 23)? «خليها 13:00», «الساعة ١٢:٣٠». */
function isJustATime(text: string): boolean {
  const t = String(text ?? "").trim();
  return /^(?:خليها|اعملها|يبقى|خليها\s+لي|الساعة|معاد|ميعاد)?\s*[0-9٠-٩]{1,2}\s*[:.٫]\s*[0-9٠-٩]{2}\s*(?:صباحاً|صباحا|مساءً|مساء|ظهراً|ظهرا|الصبح|العصر|بالليل)?$/i.test(
    t,
  );
}

/** The day question a day phrase gets when it cannot name one day (2026-12-11 round 23). */
function dayQuestion(text: string, lang: "ar" | "en"): string {
  const week = /الأسبوع|الاسبوع|week/i.test(String(text ?? ""));
  if (lang === "en") return week ? "Which day next week suits you? Tell me the day and I'll show the free times." : "Which day suits you?";
  return week
    ? "تحب أنهي يوم في الأسبوع الجاي؟ قولي اليوم وأنا أقولك المواعيد الفاضية."
    : "أنهي يوم يناسبك؟";
}

/** Ask for the name while the slot stays held (2026-12-11 round 23). */
function askForName(
  conversation: Conversation,
  phone: string,
  clinicId: number,
  slot: { start_at: string; end_at: string },
  lang: "ar" | "en",
): string {
  const ctx = conversation.context as { proposedSlot?: unknown; awaitingNameForSlot?: boolean; nameAskCount?: number };
  ctx.proposedSlot = slot;
  ctx.awaitingNameForSlot = true;
  ctx.nameAskCount = Number(ctx.nameAskCount ?? 0) + 1;
  conversation.setState("collecting_details");
  persistConversation(phone, clinicId, conversation);
  const when = `${dateLabel(slot.start_at, lang)} ${lang === "en" ? "at" : "الساعة"} ${formatTime12h(slot.start_at, lang)}`;
  const question = lang === "en" ? `I'll book ${when}. What name shall I put on the appointment?` : `هحجزلك ${when}. اسم حضرتك إيه؟`;
  conversation.msgs.push({ role: "assistant", content: question });
  return question;
}

/** The one line a finished write opens with. A move is not a new booking and must not read as one. */
/** Moves made in this process, keyed by phone: a turn's reply reads the move from here when the
 *  context it is built from no longer carries it (2026-12-11 round 29). */
const recentMoves = new Map<string, { from: string; to: string; at: number }>();

/** Put a just-made move onto the context a confirmation is built from, and store it, so the next
 *  turn cannot answer "you already have an appointment" about the row this turn moved. */
function adoptRecentMove(
  ctx: ConversationContext,
  phone: string,
  appt: { start_at: string } | null | undefined,
  persist: () => void,
): void {
  if (ctx.movedFrom || !appt) return;
  const rec = recentMoves.get(phone);
  if (!rec || rec.to !== appt.start_at || Date.now() - rec.at > 30_000) return;
  ctx.movedFrom = rec.from;
  ctx.movedTo = rec.to;
  persist();
}

function bookingDoneHeader(ctx: ConversationContext, lang: SupportedLanguage): string {
  if (ctx.movedFrom) {
    const fromIso = ctx.movedFrom;
    const toIso = ctx.movedTo ?? ctx.movedFrom;
    // A move that also changes the day names both days (2026-12-11 round 28). "from 10:00 to
    // 9:00" when the day moved too reads as a one-hour shift, and the patient turns up on the
    // wrong day.
    const sameDay = fromIso.slice(0, 10) === toIso.slice(0, 10);
    const label = (iso: string) =>
      sameDay
        ? formatTime12h(iso, lang)
        : lang === "en"
          ? `${dateLabel(iso, "en")} at ${formatTime12h(iso, "en")}`
          : `${dateLabel(iso, "ar")} الساعة ${formatTime12h(iso, "ar")}`;
    const from = label(fromIso);
    const to = label(toIso);
    return lang === "en"
      ? `I moved your appointment from ${from} to ${to}.`
      : `تم تغيير معادك من ${from} لـ ${to}.`;
  }
  return lang === "en" ? "Your appointment is booked." : "تم حجز موعدك.";
}

async function commitBooking(
  phone: string,
  ctx: ConversationContext,
  clinic: Clinic
): Promise<void> {
  const slot = ctx.proposedSlot;
  if (!slot) {
    throw new Error("commitBooking called without a proposed slot");
  }
  // A patient who already has an active appointment and names another free time is moving it, not
  // adding one (2026-12-11 round 26). This used to write a second confirmed row and then tell the
  // patient the new time was "their existing appointment" — the clinic saw two appointments for one
  // person, and the copy was false.
  {
    const active = getActiveAppointmentByPhone(phone, clinic.id);
    if (active && active.start_at !== slot.start_at) {
      await rescheduleBooking(phone, { start_at: slot.start_at, end_at: slot.end_at }, clinic);
      logger.info({ phone: maskPhone(phone), from: active.start_at, to: slot.start_at }, "moved the patient's existing appointment");
      ctx.movedFrom = active.start_at;
      ctx.movedTo = slot.start_at;
      return;
    }
    if (active && active.start_at === slot.start_at) {
      // The same time again: nothing to write, and nothing went wrong. The appointment is already
      // on the calendar at that time, so the caller can confirm it instead of reporting a conflict
      // (2026-12-11 round 27: a service answer that had already written the row came back as "that
      // time was taken while we were sorting the service").
      ctx.alreadyAtSlot = true;
      return;
    }
  }
  // The slot was checked when the patient picked it, but the write happens a turn later: the
  // clinic's day can roll over in between, and another patient can take the time. Re-check against
  // the clock and the calendar before writing anything (2026-12-09).
  if (!revalidateSlot(slot as any, clinic, ctx.doctorName ?? null)) {
    const gone = new Error("slot is no longer bookable");
    gone.name = "AppointmentConflictError";
    throw gone;
  }
  // Nothing to book with: a clinic with no doctors takes no bookings (2026-12-11).
  if ((clinic.doctors ?? []).length === 0) {
    const none = new Error("clinic has no doctors");
    none.name = "AppointmentConflictError";
    throw none;
  }
  // The name on the appointment must be a name (2026-12-11 round 23): the model returned «الأسبوع
  // الجاي» as patient_name and it was written on the row while the held slot booked. A day phrase is
  // never a name, whoever supplied it.
  if (ctx.name && dayPhraseOnly(ctx.name)) {
    ctx.name = "" as unknown as string;
    const need = new Error("the name on the appointment is a day phrase");
    need.name = "NameRequiredError";
    throw need;
  }
  // A clinic with more than one service does not book until the service is known (2026-12-11 round
  // 23). The service is the reason on the row, and the price is looked up from it later, so an
  // unresolved reason is a booking at a price nobody chose.
  {
    const names = clinicServiceNames(clinic);
    // A treatment the clinic does not list never becomes a booking for one it does (2026-12-13):
    // the model's reason «تنظيف اسنان» was silently replaced by the only service and the patient was
    // booked, and charged, for a checkup they never chose. Ask which of the real services instead.
    const askedFor = String(ctx.reason ?? ctx.patientService ?? "").trim();
    if (
      names.length > 0 &&
      askedFor &&
      !resolveService(clinic, askedFor) &&
      UNOFFERED_TREATMENT_WORDS.test(normalizeArabicLetters(askedFor))
    ) {
      throw new ServiceRequiredError(names);
    }
    if (names.length > 1) {
      // The patient's own choice wins; a service the model inferred on its own is not a choice
      // (2026-12-11 round 26) — a two-service clinic has two prices, and a bare yes must not pick one.
      const fromPatient = ctx.patientService ? resolveService(clinic, ctx.patientService) : null;
      if (!fromPatient) throw new ServiceRequiredError(names);
      ctx.reason = fromPatient;
    } else if (names.length === 1) {
      // One service: the booking is for it, whether or not the model said so.
      ctx.reason = names[0];
    }
  }
  const chosenDoctor = canonicalDoctor(clinic, ctx.doctorName);
  const defaultDoctor = chosenDoctor ?? clinic.doctors?.[0]?.name ?? (ctx.language === "en" ? DEFAULT_DOCTOR_EN : DEFAULT_DOCTOR_AR);
  const defaultPatient = ctx.language === "en" ? "Patient" : "مريض";

  const appt = createAppointment({
    clinic_id: clinic.id,
    phone,
    name: cleanPatientName(ctx.name) ?? defaultPatient,
    doctor_name: chosenDoctor ?? defaultDoctor,
    doctor_id: doctorIdFor(clinic.doctors, chosenDoctor ?? defaultDoctor),
    start_at: slot.start_at,
    end_at: slot.end_at,
    reason: ctx.reason ?? undefined,
    status: "confirmed",
    source: "whatsapp",
  });
  if (ctx.name && ctx.name !== "مريض" && ctx.name !== "Patient") {
    try {
      upsertCustomer({ phone, name: cleanPatientName(ctx.name) ?? ctx.name, language: ctx.language }, clinic.id);
    } catch (e) {
      logger.warn({ error: e }, "Failed to upsert customer on commitBooking");
    }
  }
  createRemindersForAppointment(appt.id, appt.start_at, clinic);
  writeAudit({
    clinic_id: clinic.id,
    appointment_id: appt.id,
    phone,
    action: "booking",
    event_source: "whatsapp",
    detail: { slot, status: "confirmed", doctor_name: appt.doctor_name },
  });
  // The dashboard record is the source of truth for "a booking happened"; the
  // WhatsApp alert below is an optional layer that fails silently.
  createNotification({
    clinic_id: clinic.id,
    kind: "booking",
    phone: phone.replace(/@.*$/, ""),
    patient_name: appt.name ?? ctx.name ?? null,
    detail: {
      appointment_id: appt.id,
      doctor: appt.doctor_name,
      start_at: appt.start_at,
      source: "whatsapp",
    },
  });
  void sendClinicBookingAlert(clinic, appt);
}

/** Cancel the customer's active confirmed booking */
async function cancelBooking(phone: string, clinic: Clinic): Promise<void> {
  const active = getActiveAppointmentByPhone(phone, clinic.id);
  if (!active) {
    logger.warn({ phone: maskPhone(phone) }, "cancel requested but no active appointment found");
    return;
  }
  cancelAppointmentById(active.id);
  writeAudit({
    clinic_id: clinic.id,
    appointment_id: active.id,
    phone,
    action: "cancel",
    event_source: "whatsapp",
    detail: { reason: "customer_requested", status: "cancelled" },
  });
}

/** Reschedule the customer's active confirmed booking to a new slot */
async function rescheduleBooking(
  phone: string,
  newSlot: { start_at: string; end_at: string },
  clinic: Clinic
): Promise<void> {
  const active = getActiveAppointmentByPhone(phone, clinic.id);
  if (!active) {
    logger.warn({ phone: maskPhone(phone) }, "reschedule requested but no active appointment found");
    return;
  }
  rescheduleAppointmentById(active.id, newSlot.start_at, newSlot.end_at, clinic);
  // The reply for a turn that moved the row must describe the move (2026-12-11 round 29). The
  // context that carries the move is not always the one the confirmation is built from, so the
  // move is also recorded here, at the only place a row is actually moved, keyed by phone.
  if (active.start_at !== newSlot.start_at) {
    recentMoves.set(phone, { from: active.start_at, to: newSlot.start_at, at: Date.now() });
  }
  writeAudit({
    clinic_id: clinic.id,
    appointment_id: active.id,
    phone,
    action: "modify",
    event_source: "whatsapp",
    detail: { slot: newSlot, status: "confirmed" },
  });
}

const WEEKDAY_KEYS: DayKey[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * Intelligent helper to extract user-requested hour/time and verify availability directly
 * from clinic SQLite slots. Injects 100% verified factual truth into LLM prompt.
 */

function requestsClinicStaff(text: string): boolean {
  const t = normalizeArabicLetters(text).toLowerCase();
  return /^(?:(?:لو سمحت|بعد اذنك)[،, ]+)?(?:(?:انا\s+)?(?:عايز|عاوز|عايزة|عاوزة|ممكن|محتاج|محتاجة|اريد|ينفع)\s+)?(?:اكلم|اتكلم مع|اتواصل مع|كلموني|حولني (?:لـ?|على))\s*(?:حد|انسان|بني ادم|موظف(?:ة)?|الاستقبال|فريق العيادة)(?:\s+(?:من العيادة|حقيقي|من الاستقبال))?[؟?!. ]*$/i.test(t) ||
    /^(?:please[ ,]+)?(?:(?:can|could|may) i\s+|i (?:want|need|would like) to\s+)?(?:talk to|speak to|speak with|connect me (?:to|with)|transfer me to)\s+(?:(?:a|the|an)\s+)?(?:real person|person|human|someone|receptionist|staff member|member of (?:your|the) team|reception|front desk)(?:[ ,]+please)?[?.! ]*$/i.test(t);
}

function clinicHoursQuestion(clinic: Clinic, text: string, lang: SupportedLanguage): string | null {
  const t = normalizeArabicLetters(text);
  if (priceQuestionAsked(t) || namesClockTime(t) || appointmentTime(t) ||
      /حجز|موعد|ميعاد|\b(?:book|bookings?|appointment)\b/i.test(t)) return null;
  if (!/(?:فاتحين|فاتحه|فاتحة|بتفتحوا|بتقفلوا|شغالين|مفتوح|مواعيد (?:العمل|العياده|العيادة)|ساعات العمل|\b(?:open|close|working hours|opening hours|business hours)\b)/i.test(t)) return null;
  const date = parseTargetDate(text, clinic.tz)?.date;
  const show = (day: string) => dayPlan(clinic, day);
  const intervals = (plan: ReturnType<typeof dayPlan>) => plan.intervals.map(([open, close]) => lang === "en"
    ? `from ${formatTime12h(open, lang)} to ${formatTime12h(close, lang)}`
    : `من ${formatTime12h(open, lang)} لحد ${formatTime12h(close, lang)}`).join(lang === "en" ? " and " : "، و");
  if (date) {
    const label = dateLabel(date, lang);
    const plan = show(date);
    if (plan.closed === "hours_unusable") {
      return lang === "en" ? `I can't confirm the opening hours for ${label}.` : `مقدرش أأكد لك ساعات الشغل يوم ${label}.`;
    }
    if (plan.closed || plan.intervals.length === 0) {
      return lang === "en" ? `The clinic is closed on ${label}.` : `العيادة مقفولة ${label}.`;
    }
    return lang === "en" ? `On ${label}, the clinic is open ${intervals(plan)}.` : `العيادة فاتحة ${label} ${intervals(plan)}.`;
  }
  if (!/(?:امتي|امتى|ساعات|مواعيد|\b(?:when|hours|what time)\b)/i.test(t)) return null;
  const today = todayInZone(clinic.tz);
  const days = Array.from({ length: 7 }, (_, n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10));
  // One sentence, not seven lines (2026-12-13). A WhatsApp patient asking «بتفتحوا امتي؟» got a wall
  // of seven day rows. Days that share hours are grouped, a run of three or more becomes "X to Y",
  // and a closed day is named inside the same sentence.
  const weekdays = lang === "en"
    ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
    : ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const named = days.map((day) => {
    const plan = show(day);
    const open = !plan.closed && plan.intervals.length > 0;
    return {
      name: weekdays[new Date(`${day}T00:00:00Z`).getUTCDay()],
      index: new Date(`${day}T00:00:00Z`).getUTCDay(),
      open,
      sig: open ? plan.intervals.map(([o, c]) => `${o}-${c}`).join(",") : "closed",
      plan,
    };
  });
  const runs: Array<{ sig: string; names: string[]; days: number[]; plan: ReturnType<typeof dayPlan> }> = [];
  for (const d of named) {
    if (d.sig === "closed") continue;
    const same = runs.find((r) => r.sig === d.sig);
    if (same) {
      same.names.push(d.name);
      same.days.push(d.index);
    } else runs.push({ sig: d.sig, names: [d.name], days: [d.index], plan: d.plan });
  }
  // A closed day in the middle of the week must not make the same hours be said twice (2026-12-13):
  // "Sunday to Thursday ...; Saturday ..." became "Sunday to Thursday and Saturday".
  const label = (names: string[], days: number[]) => {
    // Split on real day adjacency, not on array adjacency: Friday is closed, so Saturday is not
    // "Sunday to Saturday" (2026-12-13).
    const parts: string[] = [];
    let i = 0;
    while (i < names.length) {
      let j = i;
      while (j + 1 < names.length && days[j + 1] === days[j] + 1) j += 1;
      const span = names.slice(i, j + 1);
      if (span.length >= 3) parts.push(`${span[0]}${lang === "en" ? " to " : " لحد "}${span[span.length - 1]}`);
      else parts.push(...span);
      i = j + 1;
    }
    return parts.join(lang === "en" ? " and " : " و");
  };
  const openParts = runs.map((r) => `${label(r.names, r.days)} ${intervals(r.plan)}`);
  const closedNames = named.filter((d) => d.sig === "closed").map((d) => d.name);
  if (!openParts.length) return null;
  if (lang === "en") {
    return (
      `The clinic is open ${openParts.join("; ")}.` +
      (closedNames.length ? ` Closed: ${closedNames.join(", ")}.` : "")
    );
  }
  return (
    `العيادة فاتحة ${openParts.join("؛ ")}.` +
    (closedNames.length ? ` ومقفولة ${closedNames.join("، ")}.` : "")
  );
}

/** Refusals of a doctor's name, in both languages. */
/** What the database holds for this patient's live appointment, for the claim guard. */
const DOCTOR_ROLE: Record<string, string> = {
  Dentistry: "the dentist",
  Orthodontics: "the orthodontist",
  Periodontics: "the periodontist",
  Prosthodontics: "the prosthodontist",
  "Oral Surgery": "the oral surgeon",
  Pediatrics: "the pediatrician",
  "Internal Medicine": "the internist",
  Dermatology: "the dermatologist",
  "Dermatology & Cosmetology": "the dermatologist",
  Ophthalmology: "the ophthalmologist",
  ENT: "the ENT specialist",
  "Obstetrics & Gynecology": "the gynecologist",
  Orthopedics: "the orthopedist",
  Neurology: "the neurologist",
  Cardiology: "the cardiologist",
  Urology: "the urologist",
  "General Consultant": "the consultant",
  Cosmetic: "the cosmetic specialist",
};

/**
 * A turn may not end on a bare acknowledgement with nothing to do next (2026-12-13): a patient who
 * asked about the clinic got "No problem." and the conversation stopped. Only short filler replies
 * are rewritten, so informative answers keep their wording.
 */
const DELETION_REQUEST_AR =
  /(?:امسح|امسحوا|احذف|احذفوا|شيل|شيلوا|مسح|حذف)\s*(?:لي\s*)?(?:كل\s*)?(?:ال)?(?:بيانات|بياناتي|بياناتى|حساب|حسابي|حسابى|معلومات|معلوماتي)|(?:عايز|عاوز|أريد|اريد|ممكن)\s*(?:انكم|إنكم|انك|إنك)?\s*(?:تمسح|تحذف|تشيل)/i;
const DELETION_REQUEST_EN =
  /(?:delete|remove|erase|wipe)\s+(?:all\s+)?(?:of\s+)?(?:my\s+)?(?:data|information|info|account|details)|(?:i\s+want|i'?d\s+like|please)\s+(?:you\s+)?to\s+(?:delete|remove|erase)\s+(?:my\s+)?(?:data|information|account)/i;

export function isDataDeletionRequest(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  return DELETION_REQUEST_AR.test(t) || DELETION_REQUEST_EN.test(t);
}

/** What a patient asking for deletion hears: the request went to the clinic, nothing was erased. */
export function deletionRequestReply(lang: SupportedLanguage): string {
  return lang === "en"
    ? "I've passed your request to the clinic to delete your data, and they will confirm it with you here. Nothing has been deleted yet."
    : "بعتّ طلبك للعيادة عشان تمسح بياناتك، وهما هيأكدوا معاك هنا. مفيش حاجة اتمسحت لحد دلوقتي.";
}

/**
 * A patient who declines or dismisses, whole message only (2026-12-13 verifier): «لا شكراً»,
 * «مش دلوقتي», "no thanks", "that's all" were escalated to the clinic queue and answered with the
 * handoff sentence in 19 of 24 runs. Nobody wants a reply they did not ask for, and the clinic should
 * not get a queue entry for a patient who already said no.
 */
const PURE_DECLINE_AR =
  /^(?:(?:لا|لأ)\s*(?:شكرا|شكراً|متشكر|متشكرة|متشكرين)(?:\s*جزيلا|\s*جزيلاً)?|شكرا\s*جزيلا|شكراً\s*جزيلاً)$|^(?:مش\s*محتاج|مش\s*محتاجة|مش\s*محتاجين|مش\s*دلوقتي|مش\s*دلوقت|مش\s*لازم|مفيش\s*داعي|مفيش\s*لازم|خلاص\s*كده|خلاص\s*بلاش|خلاص\s*مش\s*عايز|خلاص\s*مش\s*عاوز|خلاص\s*مش\s*عايزة|خلاص\s*مش\s*عاوزة|بلاش|سيبها|سيبها\s*كده|سيبك|لا\s*خلاص|مش\s*عايز|مش\s*عاوز|مش\s*عايزة|مش\s*عاوزة|مش\s*هحتاج|هستغنى|استغنى)$/i;
const PURE_DECLINE_EN =
  /^no[,.!\s]+(?:thanks|thank\s*you|thx|ty)$|^(?:not\s*now|not\s*right\s*now|not\s*now\s*thanks|never\s*mind|nevermind|nvm|no\s*need|no\s*need\s*thanks|i'?m\s*good|i\s*am\s*good|i'?m\s*good\s*thanks|all\s*good|we'?re\s*good|that'?s\s*all|that'?s\s*all\s*thanks|that'?s\s*it|nothing\s*else|nothing\s*else\s*thanks|i'?m\s*fine|i'?m\s*fine\s*thanks|ok\s*thanks|okay\s*thanks|bye|goodbye)$/i;

export function isPureDecline(text: string): boolean {
  const t = String(text ?? "").trim().replace(/[.!،؟…\s]+$/g, "");
  if (!t || t.length > 40) return false;
  return PURE_DECLINE_AR.test(t) || PURE_DECLINE_EN.test(t);
}

/** The closing line a declining patient gets: no question, no promise of a reply. */
export function closingLine(lang: SupportedLanguage): string {
  return lang === "en" ? "No problem. I'm here if you need anything else." : "تمام، تحت أمرك في أي وقت.";
}

/** Refusals of a doctor's name, in both languages. */
interface AppointmentSnapshot {
  id: string | null;
  status: string | null;
  start_at: string | null;
  count: number;
  /** Attendance on the live row, so a turn can tell it just marked a no-show (2026-12-13). */
  attendance?: string | null;
}

function snapshotAppointment(phone: string, clinicId: number): AppointmentSnapshot {
  try {
    const rows = getDbInstance()
      .prepare(
        "SELECT id, status, start_at, attendance_status FROM appointment WHERE clinic_id = ? AND replace(replace(replace(phone,'+',''),'@c.us',''),'@s.whatsapp.net','') LIKE ? ORDER BY created_at DESC",
      )
      .all(clinicId, `%${phone.replace(/\D/g, "")}%`) as Array<{
      id: string;
      status: string;
      start_at: string;
      attendance_status: string | null;
    }>;
    const live = rows.find((r) => r.status !== "cancelled") ?? null;
    return {
      id: live?.id ?? null,
      status: live?.status ?? null,
      start_at: live?.start_at ?? null,
      count: rows.length,
      attendance: live?.attendance_status ?? null,
    };
  } catch {
    return { id: null, status: null, start_at: null, count: 0, attendance: null };
  }
}

const CLAIM_CANCEL = /(?:تم|اتم)\s*(?:ال)?(?:الغاء|إلغاء)|اتلغ[ىت]|لغيتلك|cancel+ed|has been cancel+ed/i;
const CLAIM_CHANGE = /(?:تم|اتم)\s*(?:ال)?(?:تغيير|تعديل)|غيرتلك|نقلتلك|rescheduled|moved your appointment|changed your appointment/i;
const CLAIM_NOTE = /noted (?:that|your) preference|سجلت (?:طلبك|تفضيلك|رغبتك)|put you down for/i;

/**
 * Replace an unsupported claim of action with the truth. Independent of phrasing: it compares the
 * claim with the appointment rows before and after the turn.
 */
export function stripUnbackedActionClaim(
  reply: string,
  before: AppointmentSnapshot,
  after: AppointmentSnapshot,
  lang: SupportedLanguage,
): string {
  const cancelledNow = !!after.id && after.status === "cancelled" && before.status !== "cancelled";
  const changedNow = !!after.id && !!before.id && after.id === before.id && after.start_at !== before.start_at;
  const createdNow = !!after.id && after.id !== before.id;
  const hasAny = !!after.id || after.count > 0;
  const en = lang === "en";
  // Asking a patient to confirm cancelling an appointment that does not exist (2026-12-13 probe):
  // the patient answered "أيوه" and the bot asked again, so the two lines ping-ponged.
  if (!hasAny && /تحب ألغي موعدك الجاي|do you want me to cancel your upcoming appointment/i.test(reply)) {
    return en
      ? "There is no appointment on this number to cancel. If you booked under another number, tell me the day and time."
      : "مفيش موعد على الرقم ده أقدر ألغيه. لو حجزت برقم تاني قولي اليوم والساعة.";
  }
  if (CLAIM_CANCEL.test(reply) && !cancelledNow && !(before.id && after.id && after.status === "cancelled")) {
    if (hasAny) {
      const when = after.start_at ? after.start_at.slice(0, 16).replace("T", " ") : "";
      return en
        ? `I haven't cancelled anything: your appointment${when ? ` on ${when}` : ""} is still booked. Do you want me to cancel it?`
        : `ملغيتش حاجة: موعدك${when ? ` يوم ${when}` : ""} لسه محجوز. تحب ألغيه؟`;
    }
    return en
      ? "I couldn't find an active appointment to cancel, so nothing was cancelled. If the booking is under another number, tell me the day and time."
      : "مفيش موعد قائم على الرقم ده أقدر ألغيه، فمفيش حاجة اتلغت. لو الحجز برقم تاني قولي اليوم والساعة.";
  }
  if (CLAIM_CHANGE.test(reply) && !changedNow) {
    return en
      ? "Nothing was changed just now: there is no appointment on this number for me to move. Would you like to book one?"
      : "مفيش حاجة اتغيرت دلوقتي: مفيش موعد قائم على الرقم ده أقدر أحوّله. تحب أحجزلك موعد؟";
  }
  if (CLAIM_NOTE.test(reply) && !createdNow && !changedNow && !hasAny) {
    return en ? "Nothing is booked yet. Which day and time would you like?" : "لسه محصلش حجز. تحب أحجزلك أنهي يوم وساعة؟";
  }
  if (CLAIM_NOTE.test(reply) && !createdNow && !changedNow && hasAny) {
    return en
      ? "I haven't made a change to your appointment. Tell me the day and time you want and I will confirm it before anything is moved."
      : "مغيرتش موعدك. قولي اليوم والساعة اللي تناسبك وأنا أأكدلك قبل ما أحوّل أي حاجة.";
  }
  return reply;
}

const BARE_ACK =
  /^(?:no problem|no worries|sure|ok(?:ay)?|got it|noted|sounds good|تمام|مفيش مشكلة|مش مشكلة|حاضر|أوكي|اوكي|أوكيه|بالتأكيد|طبعا|تحت أمرك)[\s.!،…]*$/i;

/**
 * A doctor's name as an English reply can say it. Names are the clinic's own and are stored in
 * Arabic, so an English sentence either transliterates or leaves the name out (2026-12-13): an
 * Arabic name in an English sentence is the fault the patient reported.
 */
export function englishDoctorName(d: { name: string; specialty?: string }): string {
  const label = toEnglishDoctor(d.name, d.specialty);
  if (!/[\u0600-\u06FF]/.test(label)) return label;
  const spec = (label.match(/\(([^)]+)\)/) ?? [])[1];
  return spec ? `our doctor (${spec})` : "our doctor";
}

/**
 * A turn may not end on a bare acknowledgement with nothing to do next (2026-12-13): a patient who
 * asked about the clinic got "No problem." and the conversation stopped. Only short filler replies
 * are rewritten, so informative answers keep their wording.
 */
export function ensureNextStep(reply: string, lang: SupportedLanguage, opts: { bookedThisTurn?: boolean } = {}): string {
  const trimmed = (reply ?? "").trim();
  // A confirmation is its own next step: never trade it for a generic question.
  if (opts.bookedThisTurn) return reply;
  if (!trimmed) return reply;
  if (/[?؟]/.test(trimmed)) return reply;
  if (trimmed.length > 60) return reply;
  if (!BARE_ACK.test(trimmed)) return reply;
  return lang === "en"
    ? "Sure. Would you like me to book you an appointment, or is there something else you'd like to know about the clinic?"
    : "تمام. تحب أحجزلك موعد، ولا عندك سؤال تاني عن العيادة؟";
}

/** Refusals of a doctor's name, in both languages. */
const DOCTOR_REFUSAL =
  /(?:isn'?t|is not|there is no|no)\s+(?:a\s+)?doctor\s+by\s+that\s+name|no doctor by that name|no doctor with that name|مفيش عندنا (?:دكتور|طبيب) بالاسم/i;

/**
 * A doctor the patient never named must not be refused (2026-12-13). The model can produce
 * «There isn't a doctor by that name here» for a question about the doctor, exactly as the engine's
 * named-doctor branch used to; when the patient gave no name, the clinic's real doctors are listed.
 */
export function stripUnaskedDoctorRefusal(
  reply: string,
  text: string,
  clinic: Clinic,
  lang: SupportedLanguage,
): string {
  if (!DOCTOR_REFUSAL.test(reply)) return reply;
  const tail = doctorMentionTail(text);
  const named = !!tail && !tailIsQuestionOrDescriptor(tail) && !namesConfiguredSpecialty(clinic, tail) && !tailNamesClinicDoctor(clinic, tail);
  if (named) return reply;
  const doctors = clinic.doctors ?? [];
  if (!doctors.length) return reply;
  const names = doctors
    .map((d) => (lang === "en" ? toEnglishDoctor(d.name, d.specialty) : d.specialty ? `${d.name} (${d.specialty})` : d.name))
    .join(lang === "en" ? ", " : "، ");
  return lang === "en"
    ? `${doctors.length > 1 ? "Our doctors are" : "Our doctor is"} ${names}. Would you like an appointment?`
    : `${doctors.length > 1 ? "الدكاترة عندنا" : "الدكتور عندنا"}: ${names}. تحب تحجز؟`;
}

/** Known facts win before the model can decide to hand a request to staff. */
function clinicFactReply(clinic: Clinic, text: string, lang: SupportedLanguage): string | null {
  const t = normalizePriceText(text);
  if (priceQuestionAsked(t) && !haggleAsked(t) && !isCancelIntent(t) && !isRescheduleIntent(t)) {
    const facts = priceFacts(clinic);
    const priced = facts.filter(row => row.price !== null);
    const words = (value: string) => normalizePriceText(value).split(" ").filter(Boolean).map(word => word.replace(/^ال(?=.{3})/, ""));
    const input = new Set(words(t));
    const recordedMatches = facts.filter(row => words(row.label).every(w => input.has(w)));
    const strongest = Math.max(0, ...recordedMatches.map(row => words(row.label).length));
    const matched = recordedMatches.filter(row => words(row.label).length === strongest && row.price !== null);
    const consult = /\b(?:checkup|check up|consultation|exam|examination)\b|كشف|استشار/;
    const genericWords = /^(?:بكام|بكم|كام|سعر|اسعار|تكلفه|كشف|استشاره|عندكم|عندكو|عايز|اعرف|لو|سمحت|خلاص|سيبك|هو|هي|من|فضلك|how|much|is|are|a|an|the|your|you|checkup|check|up|consultation|exam|examination|cost|costs|charge|do|does|price|pricing|please|for|what)$/;
    const askingList = /(?:اسعار (?:كل |جميع )?الخدمات|قائمه الاسعار|\b(?:price list|list of prices|all prices)\b)/.test(t);
    const genericConsultation = [...input].every(w => genericWords.test(w));
    const consultRows = priced.filter(row => consult.test(normalizePriceText(row.label)));
    const recordedConsults = facts.filter(row => consult.test(normalizePriceText(row.label)));
    const rows = strongest ? matched : askingList ? priced : genericConsultation ? consultRows : [];
    if (rows.length) {
      const genericSingle = genericConsultation && !askingList && rows.length === 1 && recordedConsults.length <= 1;
      return rows.map(row => {
        const amount = lang === "en" ? `${row.price} ${row.currency}` : `${row.price} ${currencyAr(row.currency)}`;
        const label = genericSingle ? (lang === "en" ? "The checkup is" : "الكشف بـ") : `${row.label}:`;
        return `${label} ${amount}.`;
      }).join("\n");
    }
    // An unrecorded price stays on the existing clinic-team path, never quote another service.
    // A question such as “how many doctors?” was not a price question to start with.
  }
  if (/^(?:(?:فين|وين|ايه|ممكن|لو سمحت|عايز اعرف) )?(?:(?:عنوان|موقع)(?: العياده| العيادة)?|العياده فين|العيادة فين)|^(?:where (?:are you|is (?:the|your) clinic)|(?:what is |what s |can i get )?(?:the |your )?(?:clinic )?address|location)\b/.test(t) &&
      !/(?:باركينج|parking|directions|مواصلات)/i.test(t)) {
    const address = (lang === "en" ? clinic.address_en || clinic.address : clinic.address)?.trim();
    if (address) return lang === "en" ? `The clinic address is ${address}.` : `العنوان: ${address}.`;
  }
  const hours = clinicHoursQuestion(clinic, text, lang);
  if (hours) return hours;
  if (/^(?:مين|ايه|ممكن|عايز اعرف)?\s*(?:اسماء |قائمه )?(?:الدكاتره|الدكاترة|الاطباء)(?: المتاحين| عندكم| الموجودين| مين)?$|^(?:(?:who|which|what) (?:are |do you have )?(?:your |the )?doctors|(?:can i get |please send )?(?:a |the )?(?:list of )?doctors(?: do you have)?)$/.test(t)) {
    const doctors = clinic.doctors.filter(d => d?.name?.trim());
    if (!doctors.length) return null;
    const names = doctors.map(d => lang === "en" ? toEnglishDoctor(d.name, d.specialty) : d.specialty ? `${d.name} (${d.specialty})` : d.name);
    return lang === "en" ? `Our doctors: ${names.join(", ")}.` : `الدكاترة عندنا: ${names.join("، ")}.`;
  }
  return null;
}

/** Treatments patients ask for by name; when the clinic does not list one, it says so (2026-12-13). */
const UNOFFERED_TREATMENT_WORDS =
  /(تنظيف|جير|تبييض|حشو|خلع|تقويم|زرع|زراعه|عصب|جذور|تركيب|طقم|عدسات|فينير|هوليوود|اشعه|تحاليل|ليزر|فيلر|بوتوكس|تجميل|بلازما|شفط|تكميم|منظار|قسطره|غسيل كلوي|علاج طبيعي|تخدير|خياطه|جبس|cleaning|whitening|filling|extraction|braces|implant|root canal|veneer|crown|denture|x-?ray|laser|filler|botox)/i;

/** Does the patient's message ask for an appointment? Used only to word a refusal honestly. */
function looksLikeBookingRequest(text: string): boolean {
  return /(احجز|أحجز|حجز|ميعاد|موعد|كشف|book|booking|appointment|reserve|slot)/i.test(text);
}

/** A request for a new slot, not a question about an existing booking or a policy. */
function requestsBookingOpenings(text: string): boolean {
  if (namesClockTime(text) || appointmentTime(text) || isCancelIntent(text) ||
      isRescheduleIntent(text) || priceQuestionAsked(text)) return false;
  // A patient thinking out loud is not a booking request (2026-12-13): «انا مش عارف احجز ولا لا» was
  // answered with three times to choose from, which reads as the bot ignoring the hesitation.
  if (/(?:مش عارف|مش عارفه|مش متاكد|مش متأكد|ولا لا|محتار|محتاره|can'?t decide|not sure)/i.test(text)) return false;
  const t = normalizeArabicLetters(text).toLowerCase();
  if (/(?:حجزي|موعدي|ميعادي|الحجز بتاعي|ما تحجز|مش عايز|لا تحجز|ساعات العمل|مواعيد العمل)|\b(?:my (?:booking|appointment)|don['’]t|do not|cannot|can['’]t|opening hours|working hours|how (?:do|can) i|what (?:is|are))\b/i.test(t)) return false;
  // Compose intent from a booking verb, or an appointment noun plus a request cue. A bare
  // appointment noun is also a request, but mentioning one in a factual sentence is not.
  const ar = t.match(/[\p{Script=Arabic}]+/gu) ?? [];
  const en: string[] = t.match(/[a-z]+/g) ?? [];
  return ar.some(w => /^(?:[وف])?(?:احجز|احجزلي|احجزيلي|نحجز)$/.test(w)) ||
    (ar.some(w => /^(?:ال)?(?:موعد|ميعاد|حجز)$/.test(w)) &&
      (ar.length === 1 || ar.some(w => /^(?:عايز[ةه]?|عاوز[ةه]?|اريد|محتاج[ةه]?|ممكن|لو|في)$/.test(w)))) ||
    (/^(?:(?:hi|hello|hey|please)[,!. ]+)?(?:book|reserve)\b/.test(t) ||
      (en.some(w => w === "book" || w === "reserve") && en.some(w => /^(?:can|could|may|want|need|like|please|ready)$/.test(w)))) ||
    (/^(?:do|did|would|could) you have\b/i.test(t) && /\b(?:anything|availability|openings?|slots?)\b/i.test(t) &&
      (namedWeekday(t) !== null || /\b(?:today|tomorrow|tomorow|week|morning|afternoon|evening)\b/i.test(t))) ||
    (en.some(w => /^(?:appointment|booking|slot)$/.test(w)) &&
      (en.length === 1 || en.some(w => /^(?:can|could|may|want|need|like|please|available|get)$/.test(w))));
}

/**
 * A doctor the patient named that this clinic does not have, or null (2026-12-11).
 *
 * The booking path used to fall through to the clinic's first doctor when the name did not resolve,
 * and the patient was told they had booked with a doctor they never named. One doctor in the list
 * is not a swap (there is nobody else it could be), so this only fires when there is a choice.
 */
export function doctorMentionTail(text: string): string | null {
  const match = /(?:^|\s)(?:د\.?|(?:ال)?دكتور(?:ة|ه)?|(?:the\s+)?(?:dr\.?|doctor))\s+([A-Za-z\u0600-\u06FF][A-Za-z\u0600-\u06FF\s]{0,40})/i.exec(text);
  const tail = (match?.[1] ?? "").trim();
  return tail ? tail : null;
}

/** Is the word after "دكتور" a specialty the clinic actually lists? Then it is not a name. */
export function namesConfiguredSpecialty(clinic: Clinic, tail: string): boolean {
  // «في دكتور جلدية؟» — the question mark rode along on the specialty word, so a clinic that does
  // have a dermatologist answered "no such doctor or specialty" and listed her in the same
  // sentence (2026-12-12). Strip punctuation before comparing the word.
  const first = (tail.split(/\s+/)[0] ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
  if (!first) return false;
  const norm = (v: string) =>
    v.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim();
  const target = norm(first);
  if (target.length < 2) return false;
  return (clinic.doctors ?? []).some((d) => {
    const specialty = norm(String((d as { specialty?: string }).specialty ?? ""));
    if (!specialty) return false;
    return specialty.split(" ").some((word) => word === target || (target.length >= 3 && word.includes(target)));
  });
}

/**
 * Words that follow «دكتور» in a question or a description, never in a doctor's name
 * (2026-12-12). The named-doctor branch read the whole tail as a surname, so a patient asking
 * «هو الدكتور ده اسمه ايه؟» was told «مفيش عندنا دكتور بالاسم ده», and a single-doctor clinic
 * said the same about its own doctor when asked «هو الدكتور سامي موجود؟».
 */
const NOT_A_NAME_WORDS = new Set<string>([
  "ده", "دا", "دي", "ديه", "ايه", "مين", "كويس", "كويسه", "شاطر", "شاطره", "محترم", "محترمه",
  "موجود", "موجوده", "متاح", "متاحه", "بيشتغل", "بتشتغل", "شغال", "شغاله", "بيكشف", "بتكشف",
  "متخصص", "متخصصه", "تاني", "تانيه", "عنده", "عندها", "فين", "امتي", "ليه", "ليش", "خبره",
  "جديد", "جديده", "كبير", "صغير", "مصري", "مصريه", "اسعاره", "سعره", "سعرها", "عنوانه",
  "عيادته", "مواعيده", "احسن", "افضل", "مختلف", "غيره", "نفسه", "اللي", "اسمه", "اسمها",
  "اخر", "تخصصه", "شهاداته", "بياخد", "بيحجز",
  // Function words and request words that never sit inside a doctor's name (2026-12-13): «انت دلوقتي
  // دكتور وأنا عايز روشتة» was read as a doctor called «وأنا عايز روشتة لمضاد حيوي».
  "انا", "انت", "انتو", "انتم", "هو", "هي", "احنا", "حضرتك", "دلوقتي", "كمان", "بس", "يعني",
  "لو", "لما", "علشان", "عشان", "بعد", "قبل", "النهارده", "بكره", "امبارح", "عايز", "عاوز",
  "محتاج", "محتاجه", "ممكن", "اريد", "عندك", "عندكم", "بتاع", "بتاعت", "روشته", "وصفه",
  "دوا", "دواء", "مضاد", "مسكن", "كريم", "مرهم", "حقنه", "جرعه", "علاج", "بتبيع", "بتعمل",
  "شغالين", "بتشتغلوا", "فيه", "في", "من", "على", "عن", "مع", "ولا", "او", "و", "اللي",
  "يشوف", "تكشف", "يكشف", "اشوف", "يشتغل", "تشتغل", "يعالج", "تعالج", "يعمل", "تعمل",
  "ابني", "بنتي", "والدتي", "والدي", "بالليل", "بالنهار", "الصبح", "الضهر", "بليل",
  "الجمعه", "السبت", "الاحد", "الاتنين", "الثلاث", "الاربع", "الخميس",
  "what", "whats", "who", "which", "is", "are", "good", "better", "best", "available", "another",
  "other", "will", "the", "this", "that", "name", "experience", "fee", "fees", "charge", "charges",
  "price", "prices", "cost", "how", "much", "when", "where", "why", "any", "today", "tomorrow",
  "working", "work", "works", "open", "closed", "specialty", "speciality", "specialist",
]);

const TITLE_WORDS = new Set(["د", "دكتور", "دكتوره", "الدكتور", "الدكتوره", "dr", "dr.", "doctor", "the"]);

function tailWords(tail: string): string[] {
  return normalizeArabicLetters(tail)
    .toLowerCase()
    .replace(/ة/g, "ه")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0 && !TITLE_WORDS.has(w));
}

/** Is what follows «دكتور» a question or a description rather than a name? */
function tailIsQuestionOrDescriptor(tail: string): boolean {
  return tailWords(tail).some(
    (w) => NOT_A_NAME_WORDS.has(w) || NOT_A_NAME_WORDS.has(w.replace(/^(?:و|ف)/, "")),
  );
}

/** Does the tail name a doctor this clinic actually has? */
function tailNamesClinicDoctor(clinic: Clinic, tail: string): boolean {
  const said = tailWords(tail);
  const saidText = said.join(" ");
  return (clinic.doctors ?? []).some((d) => {
    const words = tailWords(String((d as { name?: string })?.name ?? ""));
    // Only the given name and the full name count. A shared particle like «عبد» is not enough:
    // «عايز دكتور محمود عبد العزيز» must not be read as the clinic's own «د. سامي عبد الله»
    // (2026-12-12).
    const given = words[0] ?? "";
    const byGiven = given.length >= 3 && said.includes(given);
    const byFull = words.length >= 2 && saidText.includes(words.join(" "));
    return byGiven || byFull;
  });
}

export function unknownDoctorMention(clinic: Clinic, text: string): string | null {
  if ((clinic.doctors ?? []).length < 2) return null;
  const tail = doctorMentionTail(text);
  // "عايز دكتور" with nothing after it, or "عايز دكتور أسنان": a request, not a name (2026-12-11).
  if (!tail) return null;
  // A question about the doctor («هو الدكتور ده اسمه ايه؟», "which doctor will I see?") is not a
  // patient naming someone the clinic does not have (2026-12-12).
  if (tailIsQuestionOrDescriptor(tail)) return null;
  if (tailNamesClinicDoctor(clinic, tail)) return null;
  if (namesConfiguredSpecialty(clinic, tail)) return null;
  if (resolveDoctorName(clinic, text)) return null;
  return text.slice(0, 80);
}

/**
 * A one-doctor clinic whose only doctor is not the one the patient named (2026-12-11). The booking
 * still goes to that doctor — there is nobody else — but the patient is told so and asked to
 * confirm, instead of being booked with someone they did not name and never hearing about it.
 */
export function onlyDoctorMismatch(clinic: Clinic, text: string): string | null {
  const doctors = clinic.doctors ?? [];
  if (doctors.length !== 1) return null;
  const only = doctors[0].name;
  const tail = doctorMentionTail(text);
  if (!tail) return null;
  // A question or a description after «دكتور» is not a patient naming another doctor
  // (2026-12-12): «هو الدكتور سامي موجود؟» was answered with the clinic's own doctor refused.
  if (tailIsQuestionOrDescriptor(tail)) return null;
  if (tailNamesClinicDoctor(clinic, tail)) return null;
  if (namesConfiguredSpecialty(clinic, tail)) return null;
  const norm = (v: string) =>
    v.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim();
  const mentioned = norm(tail);
  const mine = norm(only);
  if (!mentioned || !mine) return null;
  if (mine.includes(mentioned) || mentioned.includes(mine)) return null;
  const mineWords = mine.split(" ").filter((w) => w.length >= 3);
  if (mineWords.length > 0 && mineWords.every((w) => mentioned.includes(w))) return null;
  return only;
}

/**
 * Specialties patients name without naming a doctor: "عايز دكتور أسنان", "عايزة دكتورة جلدية",
 * "عايز دكتور عيون" (2026-12-11). Without this list a specialty no doctor at the clinic happens to
 * have was read as a patient's name, and the answer was "we have no doctor by that name" — the
 * wrong sentence for a request the clinic could answer honestly.
 */
const SPECIALTY_WORDS =
  /^(?:عيون|عين|اسنان|جلديه|جلد|باطنه|اطفال|نسا|نساء|توليد|عظام|قلب|انف|اذن|مسالك|مخ|اعصاب|تجميل|اشعه|تحاليل|اورام|سكر|ضغط|هضمي|روماتيزم|صدر|كلي|كبد|تغذيه|نفسي|نفسيه|اسره|عام|طبيب|بيطري|تخدير|جراحه|مناعه|حساسيه|رمد|سمع|تخاطب|طبيعي|وراثه|اسنان|جهاز|dental|dentist|eyes?|ophthalmolog\w*|dermatolog\w*|pediatric\w*|cardio\w*|orthoped\w*|gynecolog\w*|internal|neurolog\w*|psychiatr\w*|nutrition\w*|general|ent|vet\w*|surg\w*|anesthe\w*|immunolog\w*|allerg\w*|physio\w*)$/i;


/**
 * A specialty the patient asked for that no doctor at this clinic covers, or null. The word is
 * returned so the answer can name it: a specialty is not a name, and saying so is not a refusal
 * of the patient's request.
 */
export function missingSpecialtyMention(clinic: Clinic, text: string): string | null {
  // A clinic with no doctors at all has its own answer for a booking request, and nothing to list.
  if ((clinic.doctors ?? []).length === 0) return null;
  const tail = doctorMentionTail(text);
  if (!tail) return null;
  // «في دكتور جلدية؟»: the word arrives with its question mark, and the specialty list is compared
  // against letters, not punctuation (2026-12-12).
  const parts = tail
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]+/gu, ""))
    .filter(Boolean);
  let head = parts[0] ?? "";
  let word = head;
  // «عايز دكتور تخصص مخ واعصاب» names the specialty after the word «تخصص» (2026-12-12).
  if (head && /^(?:تخصص|speciality|specialty|specialist)$/i.test(normalizeArabicLetters(head))) {
    head = parts[1] ?? "";
    word = parts.slice(1, 3).join(" ");
  }
  if (!head) return null;
  // "جلدية" and "جلديه" are the same word written two ways; so are "أسنان" and "اسنان".
  const normalized = normalizeArabicLetters(head).toLowerCase().replace(/ة/g, "ه");
  // Only the list decides (2026-12-11). A shape rule — "ends in ـي, so it is a specialty" — read
  // Egyptian surnames (الشربيني، منصوري، البدري) as specialties and answered "we have no doctor
  // for الشربيني" while listing د. الشربيني in the same sentence.
  if (!SPECIALTY_WORDS.test(normalized)) return null;
  if (namesConfiguredSpecialty(clinic, tail)) return null;
  return word;
}

/**
 * The slot a bare "yes" books, or null (2026-12-11).
 *
 * When the bot has just printed times, "أيوه" means the first of them. The turn used to go back to
 * the model, and a model that re-proposed the time it had just refused looped the patient through
 * the same refusal forever with nothing written. The engine answers it itself: the first offered
 * time that is still free, in the order it printed them.
 */
export function bareYesPick(
  userText: string,
  offered: { day?: string; times?: string[] } | null | undefined,
  clinic: Clinic,
  doctorName: string | null,
): { start_at: string; end_at: string } | null {
  if (!isBareYes(userText)) return null;
  const day = offered?.day;
  const first = (offered?.times ?? [])[0];
  if (!day || !first) return null;
  const slot = slotAt(day, first, clinic);
  return revalidateSlot(slot as any, clinic, doctorName) ? slot : null;
}

/** The slot that starts at `time` on `day`, with the clinic's own slot length. */
function slotAt(day: string, time: string, clinic: Clinic): { start_at: string; end_at: string } {
  const minutes = Number(clinic.slot_minutes) || 20;
  const [h, m] = String(time).split(":").map((v) => Number(v));
  const endTotal = h * 60 + m + minutes;
  const end = `${String(Math.floor(endTotal / 60)).padStart(2, "0")}:${String(endTotal % 60).padStart(2, "0")}`;
  return { start_at: `${day}T${time}:00`, end_at: `${day}T${end}:00` };
}

export type BareYesSource = "confirmation" | "offered" | "held" | null;

/**
 * Which slot a bare yes commits, and where that slot came from (2026-12-11).
 *
 * The bot can be asking the patient about exactly one slot — "أحجزلك الأحد 20 ديسمبر الساعة 10؟" —
 * or about a list it has just printed. Those are different questions and the answer must not be
 * taken from the wrong one: preferring the last recorded list booked 13 December when the bot had
 * asked about 20 December.
 */
export function bareYesChoice(
  state: string,
  proposedSlot: { start_at: string; end_at: string } | null | undefined,
  offered: { day?: string; times?: string[] } | null | undefined,
  clinic: Clinic,
  doctorName: string | null,
  userText: string,
): { slot: { start_at: string; end_at: string }; source: Exclude<BareYesSource, null> } | null {
  if (!isBareYes(userText)) return null;
  // Mid-flow the engine is asking about one slot — it printed it and is waiting for a yes. That
  // is the slot a yes means, whatever else it recorded later (2026-12-11).
  if (["confirming", "choosing_slot", "collecting_details"].includes(state) && proposedSlot?.start_at) {
    const slot = { start_at: proposedSlot.start_at, end_at: proposedSlot.end_at ?? slotAt(String(proposedSlot.start_at).slice(0, 10), String(proposedSlot.start_at).slice(11, 16), clinic).end_at };
    return revalidateSlot(slot as any, clinic, doctorName) ? { slot, source: "confirmation" } : null;
  }
  const fromOffers = bareYesPick(userText, offered, clinic, doctorName);
  if (fromOffers) return { slot: fromOffers, source: "offered" };
  return null;
}

/**
 * What the engine keeps of a conversation across a restart (2026-12-11). One place, so the fields
 * written and the fields read back on resume cannot drift apart again.
 */
function persistConversation(phone: string, clinicId: number, conversation: Conversation): void {
  upsertConversationState(
    phone,
    {
      state: conversation.state as any,
      context: {
        name: conversation.context.name,
        doctorName: conversation.context.doctorName,
        proposedSlot: conversation.context.proposedSlot,
        reason: conversation.context.reason,
        timeConfirmAsked: conversation.context.timeConfirmAsked,
        language: conversation.context.language,
        lastRefusalReason: (conversation.context as any).lastRefusalReason,
        offeredSlots: conversation.context.offeredSlots,
        awaitingNameForSlot: (conversation.context as any).awaitingNameForSlot,
        pendingRolledDate: conversation.context.pendingRolledDate,
        history: conversation.msgs ? conversation.msgs.map((m) => ({ role: m.role, content: m.content })) : [],
      },
    },
    clinicId,
  );
}

/**
 * The day the patient already chose in this conversation, as an ISO date in the clinic's timezone.
 * A follow-up like «خليها 9 الصبح» carries no day of its own, so the day has to come from the turn
 * that named it. Walks back over the patient's own messages only.
 */
export function carriedRequestDay(
  messages: Array<{ role: string; content: string }>,
  tz: string,
  now: Date = new Date(),
): string | null {
  // The clock is a parameter so tests can pin it: reading the real clock here made the a05
  // negative control pass in the evening and fail after midnight (found 2026-12-10, 00:20).
  const todayStr = todayInZone(tz, now.getTime());
  const todayDt = new Date(`${todayStr}T00:00:00Z`);
  const users = messages.filter((m) => m.role === "user").slice(-4).reverse();
  for (const m of users) {
    const t = String(m.content ?? "").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
    if (/(?:بعد\s+بكره|بعد\s+بكرة|بعد\s+غدا|بعد\s+غداً|day after tomorrow)/i.test(t)) {
      return new Date(todayDt.getTime() + 2 * 86400000).toISOString().slice(0, 10);
    }
    if (/(?:بكره|بكرة|غدا|غداً|tomorrow)/i.test(t)) {
      return new Date(todayDt.getTime() + 86400000).toISOString().slice(0, 10);
    }
    if (/(?:النهارده|النهاردة|اليوم|today)/i.test(t)) return todayStr;
  }
  return null;
}

export function detectTimeInquiry(
  text: string,
  clinic: Clinic,
  tz: string,
  lang: SupportedLanguage = "ar",
  /** The day the patient already chose earlier in this conversation ("بكرة" last turn). */
  carriedDay: string | null = null,
  nowMs: number = Date.now(),
): string | null {
  if (!text || text.length < 2) return null;
  // Normalize Arabic-Indic digits (٠-٩) to Latin (0-9) so regex matches both natively
  const t = text.trim().replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

  // Current wall-clock time in clinic timezone
  const nowParts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(nowMs);
  const getP = (type: string) => nowParts.find((p) => p.type === type)?.value ?? "00";
  const nowHour = parseInt(getP("hour"), 10);
  const nowMinute = parseInt(getP("minute"), 10);
  const nowTime12h = formatTime12h(
    `${String(nowHour).padStart(2, "0")}:${String(nowMinute).padStart(2, "0")}`,
    lang
  );

  // 1. Check relative time requests: "بعد ساعتين", "بعد ساعة", "كمان ساعتين", "دلوقتي", "in 2 hours", "now"
  let relativeOffsetMinutes: number | null = null;
  let relativeDesc = "";
  if (
    /(?:بعد|كمان)\s*(?:ساعتين|ساعتين\s*كده)/i.test(t) ||
    /بعد\s*ساعتين/i.test(t) ||
    /in\s*2\s*hours/i.test(t)
  ) {
    relativeOffsetMinutes = 120;
    relativeDesc = "بعد ساعتين";
  } else if (
    /(?:بعد|كمان)\s*(?:ساعة|ساعه)/i.test(t) ||
    /بعد\s*ساعة/i.test(t) ||
    /بعد\s*ساعه/i.test(t) ||
    /in\s*(?:1\s*hour|an\s*hour|one\s*hour)/i.test(t)
  ) {
    relativeOffsetMinutes = 60;
    relativeDesc = "بعد ساعة";
  } else if (
    /(?:بعد|كمان)\s*(?:نص\s*ساعة|نصف\s*ساعة|نص\s*ساعه)/i.test(t) ||
    /in\s*half\s*an\s*hour/i.test(t)
  ) {
    relativeOffsetMinutes = 30;
    relativeDesc = "بعد نصف ساعة";
  } else if (
    /(?:بعد|كمان)\s*(?:3|٣|تلات|ثلاث)\s*ساعات/i.test(t) ||
    /in\s*3\s*hours/i.test(t)
  ) {
    relativeOffsetMinutes = 180;
    relativeDesc = "بعد 3 ساعات";
  } else if (
    /(?:دلوقتي|حالاً|حالا|ينفع\s*اجي\s*دلوقتي|ممكن\s*اجي\s*دلوقتي|عاوز\s*اجي\s*دلوقتي|right\s*now|now)/i.test(
      t
    )
  ) {
    relativeOffsetMinutes = 0;
    relativeDesc = "الآن";
  }

  const todayStr = todayInZone(tz, nowMs);
  const todayDt = new Date(`${todayStr}T00:00:00Z`);

  if (relativeOffsetMinutes !== null) {
    let targetMinutes = nowHour * 60 + nowMinute + relativeOffsetMinutes;
    let targetDate = todayStr;
    let targetDateLabel = "اليوم";
    if (targetMinutes >= 24 * 60) {
      targetDate = new Date(todayDt.getTime() + 86400000).toISOString().slice(0, 10);
      targetDateLabel = "غداً";
      targetMinutes = targetMinutes % 1440;
    }
    const targetH = Math.floor(targetMinutes / 60);
    const targetM = targetMinutes % 60;
    const targetTime12h = formatTime12h(
      `${String(targetH).padStart(2, "0")}:${String(targetM).padStart(2, "0")}`
    );

    const dayKey = WEEKDAY_KEYS[new Date(`${targetDate}T00:00:00Z`).getUTCDay()];
    const intervals = clinic.working_hours[dayKey] || [];
    const inInterval = intervals.some(([o, c]) => {
      const [oh, om] = o.split(":").map(Number);
      const [ch, cm] = c.split(":").map(Number);
      return targetMinutes >= oh * 60 + om && targetMinutes < ch * 60 + cm;
    });

    const hoursDisplay =
      intervals.length > 0
        ? intervals.map(([o, c]) => lang === "en" ? `from ${formatTime12h(o, "en")} to ${formatTime12h(c, "en")}` : `من ${formatTime12h(o)} حتى ${formatTime12h(c)}`).join(lang === "en" ? " and " : " و ")
        : (lang === "en" ? "The clinic is closed on this day" : "العيادة إجازة في هذا اليوم");

    if (!inInterval) {
      if (lang === "en") {
        return `\n[Critical Schedule Notice]: The patient is asking for an appointment ${relativeDesc === "الآن" ? "right now" : "shortly"} (current time in Egypt: ${nowTime12h}, requested time: ${targetTime12h}). The clinic is currently CLOSED at this time (operating hours: ${hoursDisplay}). Explain politely to the patient in 100% English that the clinic is closed right now, and suggest available shifts during regular operating hours. Do NOT confirm any booking outside operating hours!`;
      }
      return `\n[تنبيه حاسم من جدول العيادة]: المريض يطلب الحجز ${relativeDesc} (الساعة الآن في مصر حوالي ${nowTime12h}، والوقت المطلوب سيكون حوالي ${targetTime12h}). العيادة مغلقة تماماً في هذا الوقت (مواعيد العمل الرسمية: ${hoursDisplay}). وضّح للمريض فوراً وبلطف أن العيادة مغلقة في هذا الوقت، واقترح عليه المواعيد المتاحة أثناء ساعات العمل الرسمية (الفترة الصباحية أو المسائية). ممنوع منعاً باتاً تأكيد حجز (action:"book-something") وممنوع اختراع أو فرض موعد عشوائي من نفسك!`;
    }

    const reqStart = `${targetDate}T${String(targetH).padStart(2, "0")}:${String(targetM).padStart(2, "0")}:00`;
    // The caller passes the clinic's clock (nowMs) so this is testable and so a stale clock can
    // never be mixed with the real one. Without it the availability answer used the real clock
    // while the day/period maths used nowMs (2026-12-10: a test went red at midday and green in
    // the morning for that reason).
    const daySlots = listAvailableSlots(targetDate, clinic, null, { now: new Date(nowMs) });
    const closest = [...daySlots]
      .sort((a, b) => {
        const diffA = Math.abs(new Date(a.start_at).getTime() - new Date(reqStart).getTime());
        const diffB = Math.abs(new Date(b.start_at).getTime() - new Date(reqStart).getTime());
        return diffA - diffB;
      })
      .slice(0, 2);

    if (closest.length > 0) {
      const suggestStr = closest.map((s) => formatTime12h(s.start_at, lang)).join(lang === "en" ? " or " : " أو ");
      if (lang === "en") {
        return `\n[Verified Clinic Schedule]: The patient is asking for an appointment ${relativeDesc === "الآن" ? "right now" : "shortly"} (around ${targetTime12h}). The closest available appointments are: ${suggestStr}. Offer these available slots politely in 100% English.`;
      }
      return `\n[معلومة موثوقة من جدول العيادة]: المريض يسأل عن الحجز ${relativeDesc} (حوالي ${targetTime12h}). أقرب المواعيد المتاحة له في هذا التوقيت هي: ${suggestStr}. اعرض عليه هذه المواعيد بلطف.`;
    }
  }

  // Check if text is inquiring about a time or requesting a slot
  const hasTimeKeyword =
    /(ساعة|ساعه|ميعاد|موعد|كشف|احجز|أحجز|ينفع|متاح|فاضي|الساعة|الساعه|خليها|\b\d{1,2}(?::\d{2})?\s*(?:ال)?(?:مساء|صباح|صباحا|الصبح|الظهر|العصر|بالليل|م|ص|am|pm)|بعد\s*الضهر|بعد\s*الظهر|book|schedule|appointment|time|slot|at\s+\d)/i.test(
      t
    );
  if (!hasTimeKeyword) return null;

  // Determine target calendar day
  const isTomorrow = /(بكره|غدا|غداً|بكرة|tomorrow)/i.test(t);
  const isDayAfter = /(بعد\s+بكره|بعد\s+غدا|بعد\s+غداً|day after tomorrow)/i.test(t);
  let targetDate = todayStr;
  let targetDateLabel = "اليوم";
  const namesDayItself = isTomorrow || isDayAfter || /(?:النهارده|النهاردة|اليوم|today)/i.test(t);
  if (!namesDayItself && carriedDay && carriedDay >= todayStr) {
    // "خليها 9 الصبح" after "عايز أحجز بكرة": the day came from the previous turn. Without this the
    // time was resolved against today, which had already passed, and the bot re-asked for a time it
    // had just offered.
    targetDate = carriedDay;
    targetDateLabel = carriedDay === todayStr ? "اليوم" : "غداً";
  } else if (isDayAfter) {
    targetDate = new Date(todayDt.getTime() + 2 * 86400000).toISOString().slice(0, 10);
    targetDateLabel = "بعد غد";
  } else if (isTomorrow) {
    targetDate = new Date(todayDt.getTime() + 86400000).toISOString().slice(0, 10);
    targetDateLabel = "غداً";
  }

  // Extract hour & minute
  let hour: number | null = null;
  let minute: number = 0;

  // 1. Numeric match: "الساعه 6", "6:00", "6 مساء", "6م", "6 pm", "at 6"
  const numMatch = t.match(
    /(?:الساعة|الساعه|ساعه|at)?\s*(\d{1,2})(?::(\d{2}))?\s*(مساء|مساءً|صباحا|صباحاً|م|ص|بالليل|الصبح|الظهر|العصر|pm|am)?/i
  );
  if (numMatch && numMatch[1]) {
    const rawH = parseInt(numMatch[1], 10);
    if (rawH >= 1 && rawH <= 24) {
      hour = rawH;
      if (numMatch[2]) minute = parseInt(numMatch[2], 10);
      const period = (numMatch[3] || "").toLowerCase();
      if (
        period.includes("م") ||
        period.includes("مساء") ||
        period.includes("ليل") ||
        period.includes("عصر") ||
        period.includes("pm")
      ) {
        if (hour < 12) hour += 12;
      } else if (period.includes("ص") || period.includes("صباح") || period.includes("am")) {
        if (hour === 12) hour = 0;
      }
    }
  }

  // 2. Arabic words for numbers: ستة, سبعة, تمانية, تسعة, عشرة, حداشر, تناشر, واحدة, اتنين, تلاتة, اربعة, خمسة
  if (hour === null) {
    const wordNums: Record<string, number> = {
      واحدة: 1,
      واحده: 1,
      اتنين: 2,
      اثنين: 2,
      تلاتة: 3,
      ثلاثة: 3,
      اربعة: 4,
      أربعة: 4,
      خمسة: 5,
      خمسه: 5,
      ستة: 6,
      سته: 6,
      سبعة: 7,
      سبعه: 7,
      تمانية: 8,
      ثمانية: 8,
      تسعة: 9,
      تسعه: 9,
      عشرة: 10,
      عشره: 10,
      حداشر: 11,
      "إحدى عشر": 11,
      تناشر: 12,
      "اثنا عشر": 12,
    };
    for (const [w, n] of Object.entries(wordNums)) {
      if (t.includes(w)) {
        hour = n;
        break;
      }
    }
  }

  if (hour === null || hour < 0 || hour > 24) return null;

  // Modifiers: ونص, وربع, وثلث
  if (minute === 0) {
    if (t.includes("ونص") || t.includes("ونصف")) minute = 30;
    else if (t.includes("وثلث") || t.includes("وتلت")) minute = 20;
    else if (t.includes("وربع")) minute = 15;
  }

  const dayKey = WEEKDAY_KEYS[new Date(`${targetDate}T00:00:00Z`).getUTCDay()];
  const intervals = clinic.working_hours[dayKey] || [];

  // Infer PM if ambiguous (e.g. "6" when clinic is open 17:00-21:00)
  if (hour <= 12) {
    const openH = intervals.map(([o, c]) => [
      parseInt(o.split(":")[0], 10),
      parseInt(c.split(":")[0], 10),
    ]);
    const inAm = openH.some(([o, c]) => hour! >= o && hour! < c);
    const inPm = openH.some(([o, c]) => hour! + 12 >= o && hour! + 12 < c);
    if (!inAm && inPm) {
      hour += 12;
    }
  }

  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  const reqStart = `${targetDate}T${hh}:${mm}:00`;

  // Check all free slots for that day
  // Same reason as the relative-time path above: honour the caller's clock, never the real one.
  const daySlots = listAvailableSlots(targetDate, clinic, null, { now: new Date(nowMs) });
  const exactMatch = daySlots.find((s) => s.start_at === reqStart);
  if (exactMatch) {
    const timeDisplay = formatTime12h(exactMatch.start_at, lang);
    if (lang === "en") {
      return `\n[Verified Clinic Schedule]: The patient is asking for an appointment at ${timeDisplay} (${isTomorrow ? "tomorrow" : "today"}). This slot is completely VACANT and available! Exact slot object: {"start_at":"${exactMatch.start_at}","end_at":"${exactMatch.end_at}"}. Confirm warmly to the patient in 100% English that this slot is available, and kindly ask for their name to confirm the booking.`;
    }
    return `\n[معلومة موثوقة ومؤكدة من جدول العيادة]: المريض يسأل عن موعد الساعة ${timeDisplay} (${targetDateLabel}). هذا الموعد متاح وشاغر بالكامل في العيادة ولم يحجزه أحد! كائن الموعد الدقيق هو: {"start_at":"${exactMatch.start_at}","end_at":"${exactMatch.end_at}"}. أكد للمريض فوراً وبكل وضوح وترحاب أن هذا الموعد متاح («نعم يا فندم، موعد الساعة ${timeDisplay} متاح اليوم بكل سرور!»)، واسأله عن اسمه الكريم لتأكيد الحجز.`;
  }

  // Check if requested time is within any working hours interval
  const timeNum = hour * 60 + minute;
  const inInterval = intervals.some(([o, c]) => {
    const [oh, om] = o.split(":").map(Number);
    const [ch, cm] = c.split(":").map(Number);
    return timeNum >= oh * 60 + om && timeNum < ch * 60 + cm;
  });

  const hoursDisplay =
    intervals.length > 0
      ? intervals.map(([o, c]) => lang === "en" ? `from ${formatTime12h(o, "en")} to ${formatTime12h(c, "en")}` : `من ${formatTime12h(o)} حتى ${formatTime12h(c)}`).join(lang === "en" ? " and " : " و ")
      : (lang === "en" ? "The clinic is closed on this day" : "العيادة إجازة في هذا اليوم");

  if (!inInterval) {
    const timeDisplay = formatTime12h(reqStart, lang);
    if (lang === "en") {
      return `\n[Critical Schedule Notice]: The patient is asking for ${timeDisplay} (${isTomorrow ? "tomorrow" : "today"}). This is outside clinic working hours (operating hours: ${hoursDisplay}). Explain politely in 100% English that the clinic is closed at that time, and propose available times during working hours.`;
    }
    return `\n[تنبيه حاسم من جدول العيادة]: المريض يسأل عن موعد الساعة ${formatTime12h(reqStart)} (${targetDateLabel}). هذا الموعد يقع خارج ساعات عمل العيادة بالكامل (ساعات العمل الرسمية: ${hoursDisplay}). وضّح للمريض بلطف أن العيادة مغلقة في هذا الوقت، واقترح عليه المواعيد المتاحة أثناء ساعات العمل الرسمية. ممنوع نهائياً تأكيد حجز وممنوع فرض أي موعد لم يطلبه!`;
  }

  const closest = [...daySlots]
    .sort((a, b) => {
      const diffA = Math.abs(new Date(a.start_at).getTime() - new Date(reqStart).getTime());
      const diffB = Math.abs(new Date(b.start_at).getTime() - new Date(reqStart).getTime());
      return diffA - diffB;
    })
    .slice(0, 2);

  if (closest.length > 0) {
    const suggestStr = closest.map((s) => formatTime12h(s.start_at, lang)).join(lang === "en" ? " or " : " أو ");
    if (lang === "en") {
      return `\n[Verified Clinic Schedule]: The patient is asking for ${formatTime12h(reqStart, lang)} (${isTomorrow ? "tomorrow" : "today"}). Appointments are scheduled every ${clinic.slot_minutes} minutes. The closest available slots are: ${suggestStr}. Offer these options politely in 100% English.`;
    }
    return `\n[معلومة موثوقة من جدول العيادة]: المريض يسأل عن موعد الساعة ${formatTime12h(reqStart)} (${targetDateLabel}). مواعيد العيادة مقسمة كل ${clinic.slot_minutes} دقيقة. أقرب المواعيد المتاحة له في هذا التوقيت هي: ${suggestStr}. اعرض عليه هذه المواعيد القريبة بلطف.`;
  }

  return null;
}

/** One turn of the booking conversation for text or transcribed audio */
/** Thin wrapper: a patient must never receive an empty message, whatever the path inside. */
/** The gateway must stamp the resolved clinic on every inbound patient turn. */
function eventClinicId(msg: MessageCreated): number {
  return msg.clinic_id ?? 0;
}

/**
 * A patient message that produced no reply must never disappear. It becomes a dashboard
 * notification staff can act on, whether the cause was a takeover or a bot failure.
 */
/** SQLITE_BUSY / SQLITE_LOCKED: another writer held the shared database. */
function isBusyDatabaseError(err: unknown): boolean {
  const code = sqliteCodeOf(err);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is locked|database table is locked/i.test(String((err as Error)?.message ?? ""));
}

function sqliteCodeOf(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function recordSilentMessage(
  msg: MessageCreated,
  kind: "takeover" | "skipped",
  text: string,
  botReply: string | null = null,
): void {
  const clinicId = eventClinicId(msg);
  const phone = msg.phone.replace(/@.*$/, "");
  let patientName: string | null = null;
  try {
    patientName = getCustomerByPhone(phone, clinicId)?.name ?? null;
  } catch {
    patientName = null;
  }
  createNotification({
    clinic_id: clinicId,
    kind,
    phone,
    patient_name: patientName,
    message: text.slice(0, 500),
    bot_reply: botReply ? botReply.slice(0, 500) : null,
  });
}

/**
 * WhatsApp is an optional delivery layer for a booking alert. The record in the dashboard
 * is written first and always; if the gateway is down or not paired, this fails silently.
 */
async function sendClinicBookingAlert(
  clinic: Clinic,
  appt: { name?: string | null; doctor_name?: string | null; start_at?: string | null },
): Promise<void> {
  const to = (process.env.CLINIC_ALERT_NUMBER ?? clinic.phone ?? "").trim();
  if (!to) return;
  const text =
    `حجز جديد: ${appt.name ?? "مريض"} · ${appt.doctor_name ?? ""} · ${appt.start_at ?? ""}`;
  try {
    const res = await gwFetch("/internal/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinicId: clinic.id, path: "booking_alert", phone: to, message: text }),
    });
    if (!res.ok) {
      logger.warn({ status: res.status }, "booking alert WhatsApp send failed (dashboard record kept)");
    }
  } catch (err) {
    logger.warn({ err }, "booking alert WhatsApp send failed (dashboard record kept)");
  }
}

/**
 * A facility the clinic never recorded is never answered with a confident yes or no (2026-12-13):
 * "is there parking?" came back "Yes." from the model with nothing behind it.
 *
 * The first version of this guard was worse than the bug it fixed (independent pass, same day): it
 * threw away answers the clinic HAD recorded — a wifi answer from the knowledge base came back as
 * «المعلومة دي مش مسجلة عندي» — and it fired on messages that were not facility questions at all
 * («عايز أحجز للأطفال», «عايز أحجز وأدفع كاش»). So the guard now needs a real question about a known
 * subject, and it stands down when the clinic's own knowledge base covers that subject. Its job is
 * to stop an invented answer, not a recorded one.
 */
/**
 * Word boundaries where they exist: Latin terms must not match inside a longer word ("lift" is not
 * «uplifting»). Arabic terms are matched as stems on purpose, because the patient writes «الباركنج»
 * and «وباركنج» with the article and the conjunction attached, and a boundary there would miss the
 * ordinary form (2026-12-13).
 */
const wb = (source: string) =>
  new RegExp(
    source
      .split("|")
      .map((alt) => {
        const startsLatin = /^[A-Za-z0-9]/.test(alt);
        const endsLatin = /[A-Za-z0-9]$/.test(alt);
        return `${startsLatin ? "(?<![\\p{L}])" : ""}(?:${alt})${endsLatin ? "(?![\\p{L}])" : ""}`;
      })
      .join("|"),
    "iu",
  );

const FACILITY_SUBJECTS: Array<{ id: string; re: RegExp }> = [
  { id: "parking", re: wb("باركنج|باركينج|جراج|كراج|موقف\\s+(?:ال)?سيارات|parking|park(?:ing)? lot") },
  { id: "wifi", re: wb("واي فاي|وايفاي|واي-فاي|wi-?fi") },
  { id: "access", re: wb("كرسي متحرك|كراسي متحركة|معاق|معاقين|ذوي احتياجات|رامب|منحدر|wheelchair|disabled|accessib\\p{L}*|ramp") },
  { id: "walkin", re: wb("بدون ميعاد|من غير ميعاد|walk[- ]?ins?|without (?:an )?appointment") },
  { id: "cards", re: wb("كارت|فيزا|ماستر كارد|دفع بالكارت|credit card|debit card|visa|mastercard|pay by card|payment method") },
  { id: "pharmacy", re: wb("صيدلية|pharmacy") },
  { id: "waiting", re: wb("غرفة انتظار|استراحة|waiting room") },
  { id: "atm", re: wb("atm|صراف") },
  { id: "elevator", re: wb("أسانسير|اسانسير|مصعد|elevator|lift") },
  { id: "toilet", re: wb("حمام|دورة مياه|دورة مياة|تواليت|toilet|bathroom|restroom|wc") },
  { id: "receipt", re: wb("فاتورة|فاتوره|إيصال|ايصال|receipt|invoice") },
  { id: "hours", re: wb("بتفتحوا|بتقفلوا|ساعات العمل|مواعيد العمل|فاتحين|opening hours|working hours|business hours") },
];

/**
 * A record that answers nothing is no record (2026-12-13). The bot IS the reception desk, so
 * «اسأل في الاستقبال» is a dead end with nobody behind it: hand it to the staff instead.
 */
const IS_NO_ANSWER_RECORD =
  /(?:اسأل|إسأل|اسال|كلم|اتصل|راجع)\s*(?:في|ف|على|مع)?\s*(?:الاستقبال|الريسبشن|الاستعلامات)|ask (?:at )?(?:the )?(?:reception|front desk)|check with (?:the )?(?:reception|front desk)/i;

/**
 * The clinic's recorded answer for this subject, verbatim, or null.
 *
 * Matching is on what the row is ABOUT — its question key and its keywords — and deliberately not on
 * words that happen to appear inside some other row's answer. A directions row whose answer ends
 * «وفيه باركنج جنبها» says nothing about parking, and counting it as a record is how the model came
 * to overrule the clinic. Do not "fix" this by matching the answer text again.
 *
 * Known limit, deliberately not solved here: a row the clinic keyed as "parking" whose answer is
 * about wifi is sent verbatim as the answer to a parking question. That is the clinic mis-keying its
 * own record, not a bug in this gate.
 */
function recordedFacilityAnswer(subject: { id: string; re: RegExp }, patientText: string, clinic: Clinic | null): string | null {
  if (!clinic) return null;
  if (subject.id === "hours") {
    // Opening hours are a field on the clinic, not a knowledge-base row.
    const lang: SupportedLanguage = /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en";
    const hours = clinicHoursQuestion(clinic, patientText, lang);
    return hours && hours.trim() ? hours.trim() : null;
  }
  try {
    for (const row of listKnowledgeBase(clinic.id)) {
      const about = `${row.question_key} ${(row.keywords ?? []).join(" ")}`;
      if (!subject.re.test(about)) continue;
      const answer = String(row.answer ?? "").trim();
      if (!answer) continue;
      if (IS_NO_ANSWER_RECORD.test(answer)) return null;
      return answer;
    }
  } catch {
    return null;
  }
  return null;
}

/** Every facility subject the patient named, in list order, each one once. */
export function facilitySubjectsIn(patientText: string): Array<{ id: string; re: RegExp }> {
  const text = String(patientText ?? "");
  if (!text.trim()) return [];
  return FACILITY_SUBJECTS.filter((s) => s.re.test(text));
}

/** The first facility subject the patient named, if any. */
export function facilitySubjectIn(patientText: string): { id: string; re: RegExp } | null {
  return facilitySubjectsIn(patientText)[0] ?? null;
}

export type AppointmentSnapshotLike = { id: string | null; status: string | null; start_at: string | null };

/**
 * What the DATABASE says this turn did, never what the reply says (2026-12-13). The reply is not
 * inspected at all: every attempt to read a booking or a facility claim out of free text either let
 * an invented fact through or shredded a good message, and a patient was sent the single word «فيه».
 */
export function engineActionLine(
  before: AppointmentSnapshotLike,
  after: AppointmentSnapshotLike,
  lang: SupportedLanguage,
): string | null {
  const en = lang === "en";
  const iso = after.start_at ?? before.start_at ?? "";
  const when = iso ? `${dateLabel(iso, lang)} ${en ? "at" : "الساعة"} ${formatTime12h(iso, lang)}` : "";
  const cancelledNow = !!after.id && after.id === before.id && after.status === "cancelled" && before.status !== "cancelled";
  if (cancelledNow) {
    return en
      ? `Done — I've cancelled your appointment for ${when}, and the slot is free again. If you'd rather move it than cancel, just say so.`
      : `تمام، ألغيت موعدك يوم ${when}، والوقت بقى متاح تاني. لو تحب تأجله بدل ما تلغيه قول لي.`;
  }
  const movedNow =
    !!after.id && !!before.id && after.id === before.id && before.start_at !== after.start_at && after.status !== "cancelled";
  if (movedNow) {
    return en ? `I moved your appointment to ${when}.` : `تم تغيير معادك إلى ${when}.`;
  }
  const createdNow = !!after.id && after.id !== before.id;
  if (createdNow) {
    return en ? `Your appointment is booked for ${when}.` : `تم حجز موعدك ${when}.`;
  }
  return null;
}

export type FacilityVerdict =
  | { action: "pass" }
  | { action: "handoff" }
  /** The reply is composed by the engine: an action line from the database, then one answer per
   *  subject named. `unrecorded` lists the subjects that had no record, one row each. */
  | { action: "composed"; text: string; unrecorded: string[] };

/**
 * The facility gate (2026-12-13, final). When the patient's message names a facility subject the
 * model's reply is DISCARDED and the engine composes the answer from things it owns: what the
 * database says this turn did, and the clinic's own record. Nothing from the model's text survives
 * that turn — no cutting, no stripping, no phrase lists.
 *
 * The cost, accepted: in that one case the reply is plain rather than conversational. A clinic's
 * factual answer delivered plainly beats a chatty sentence that invents, or one that gets shredded.
 */
export function guardFacilityReply(
  patientText: string,
  reply: string,
  clinic: Clinic | null,
  ctx?: { lang: SupportedLanguage; before: AppointmentSnapshotLike; after: AppointmentSnapshotLike },
): FacilityVerdict {
  const subjects = facilitySubjectsIn(patientText);
  if (subjects.length === 0) return { action: "pass" };
  const lang: SupportedLanguage = ctx?.lang ?? (/[\u0600-\u06FF]/.test(String(patientText ?? "")) ? "ar" : "en");
  const handoffLine =
    lang === "en"
      ? "I don't have that information on file. I've passed your question to the clinic team so they can reply here."
      : "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
  const actionLine = ctx ? engineActionLine(ctx.before, ctx.after, lang) : null;

  // Every subject the patient named is answered, each with its own record or its own handoff: two
  // questions in one message used to get one answer and one row at most (2026-12-13).
  const answers: string[] = [];
  const unrecorded: string[] = [];
  for (const subject of subjects) {
    const recorded = recordedFacilityAnswer(subject, String(patientText ?? ""), clinic);
    if (recorded) answers.push(recorded);
    else {
      unrecorded.push(subject.id);
      answers.push(handoffLine);
    }
  }

  if (!actionLine && unrecorded.length === 1 && answers.length === 1) {
    // One subject, nothing recorded: the ordinary handoff, with its single row.
    return { action: "handoff" };
  }
  const lines = actionLine ? [actionLine, ...answers] : answers;
  return { action: "composed", text: lines.join("\n"), unrecorded };
}

/** Does the reply answer from something the clinic actually recorded? Then it is left alone. */
function answersFromRecord(reply: string, clinic: Clinic | null): boolean {
  const text = String(reply ?? "");
  if (!text) return false;
  if (text.length > 200) return true;
  // Already a handoff (the outage retry, the insurance path, an earlier pass of this guard): leave it.
  if (/(?:فريق العيادة|هيرد عليك|هيردوا عليك|رسالتك|clinic team|reply here)/i.test(text)) return true;
  if (/\d+\s*(?:جنيه|EGP|LE\b)/i.test(text)) return true;
  // Opening hours are a recorded fact. A clock time is NOT (2026-12-13): "AM"/"PM" used to count as
  // one, so an English reply that merely offered 10:00 AM was treated as recorded and the same
  // Arabic sentence was not — the two languages took opposite paths on the same request.
  if (/(?:بنفتح|بنقفل|بيفتح|open|close)/i.test(text)) return true;
  if (clinic?.address && text.includes(String(clinic.address).slice(0, 12))) return true;
  if ((clinic?.doctors ?? []).some((d) => text.includes(d.name))) return true;
  if (/(?:تخصص|specialty|specialist|دكتور|doctor|طبيب)/i.test(text)) return true;
  return false;
}

/**
 * Day expressions the parser does not resolve to a date (2026-12-13). «الأسبوع الجاي», «آخر الأسبوع»,
 * «بعد شهر», "next week" and "end of the week" all came back as today's slots, because a null parse
 * falls back to the day of the first offer. Asking which day is the honest answer. Breadth is safe
 * here: the branch only runs when the parser produced no date, so it cannot swallow a real one.
 */
const UNRESOLVED_DAY =
  /(?:الأسبوع|الاسبوع)\s+(?:ال)?(?:لي\s+)?(?:بعد\s+)?(?:ال)?(?:جاي|جاى|قادم|القادم)|(?:آخر|اخر|نهاية|نهايه)\s*(?:ال)?(?:أسبوع|اسبوع|شهر)|بعد\s*(?:شهر|أسبوع|اسبوع|كام يوم|كذا يوم|يومين|يوم|اسبوعين|أسبوعين)|(?:الشهر|شهر)\s+(?:ال)?(?:لي\s+)?(?:جاي|جاى|قادم|القادم)|الويك\s*إند|الويك\s*اند|weekend|next\s+(?:week|month)|this\s+weekend|end\s+of\s+the\s+(?:week|month)|in\s+a\s+(?:week|day|month)|in\s+(?:a\s+)?(?:two|three|four|few|couple(?:\s+of)?)\s+(?:weeks?|days?|months?)/i;

function asksAboutADay(text: string): boolean {
  return UNRESOLVED_DAY.test(String(text ?? ""));
}

/** The patient asked a price question: the answer is about money, not about a day. */
const ASKS_A_PRICE = /(?:بكام|كام\b|سعر|أسعار|اسعار|price|how\s+much|cost)/i;

/** The reply is offering times or days, which is the only thing the which-day question replaces. */
const OFFERS_TIMES = /\d{1,2}[:.]\d{2}|\d{1,2}\s*(?:ص|م|am|pm)\b/i;

/**
 * Ask which day only when the reply itself is offering times and the day is genuinely unknown
 * (2026-12-13). The first version replaced any reply that did not print a day, so a correct price
 * answer («الكشف 400 جنيه») and a resolved date («بعد أسبوعين» = 27 ديسمبر) were both thrown away.
 */
function shouldAskWhichDay(patientText: string, reply: string, tz: string): boolean {
  if (!asksAboutADay(patientText)) return false;
  // The parser already resolved a day: nothing to ask.
  if (parseTargetDate(patientText, tz)?.date) return false;
  if (ASKS_A_PRICE.test(patientText)) return false;
  if (!OFFERS_TIMES.test(reply)) return false;
  if (NAMES_A_DAY.test(reply)) return false;
  return true;
}

/** The reply names a specific day, so the model did resolve something: leave it alone. */
const NAMES_A_DAY =
  /(?:السبت|الأحد|الاحد|الاتنين|الاثنين|الثلاث|الأربع|الاربع|الخميس|الجمعة|اليوم|بكرة|بكره|غدا|غداً|بعد\s*بكرة|saturday|sunday|monday|tuesday|wednesday|thursday|friday|today|tomorrow|\d{1,2}\s*(?:ديسمبر|يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|december|january|february|march|april|may|june|july|august|september|october|november))/i;

const ASK_WHICH_DAY = {
  en: "Which day do you mean? Tell me the day or the date and I'll show you the times.",
  ar: "تحب أنهي يوم بالظبط؟ قول لي اليوم أو التاريخ وأنا أقولك المواعيد المتاحة.",
};

function queueMissingInformation(msg: MessageCreated, lang: SupportedLanguage): string {
  const clinicId = eventClinicId(msg);
  markHandedOff(msg.phone, clinicId);
  const reply = lang === "en"
    ? "I don't have that information on file. I've passed your question to the clinic team so they can reply here."
    : "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
  // One row per question: the same message from the same patient inside ten minutes is the same
  // question, and a row each would be noise for the clinic (2026-12-13 live — three rows for three
  // "yes" replies in one stuck conversation).
  const alreadyQueued = (() => {
    try {
      return !!getDbInstance()
        .prepare(
          "SELECT 1 AS one FROM notification WHERE clinic_id = ? AND phone = ? AND message = ? AND created_at >= ? LIMIT 1",
        )
        .get(
          clinicId,
          msg.phone.replace(/@.*$/, ""),
          String(msg.msgText ?? "").slice(0, 500),
          new Date(Date.now() - 10 * 60_000).toISOString(),
        );
    } catch {
      return false;
    }
  })();
  const queued = alreadyQueued
    ? 0
    : createNotification({
        clinic_id: clinicId,
        kind: "skipped",
        phone: msg.phone.replace(/@.*$/, ""),
        message: String(msg.msgText ?? "").slice(0, 500),
        bot_reply: reply,
        detail: { reason: "unrecorded_question" },
      });
  if (queued !== null) return reply;
  journalSkippedTurn({ clinic_id: clinicId, phone: msg.phone.replace(/@.*$/, ""), reason: "skipped",
    text: String(msg.msgText ?? "").slice(0, 500) });
  return lang === "en" ? "I can't confirm that or reach the clinic team right now. Could you try again shortly?"
    : "مقدرش أأكد المعلومة أو أوصل سؤالك لفريق العيادة دلوقتي. ممكن تبعت السؤال تاني بعد شوية؟";
}

/** How many notification rows this clinic has, so a turn never queues the same question twice. */
function clinicNotificationCount(clinicId: number): number {
  try {
    const row = getDbInstance().prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinicId) as
      | { n: number }
      | undefined;
    return Number(row?.n ?? -1);
  } catch {
    return -1;
  }
}

/**
 * A message can ask about a facility and ask to book in the same breath (2026-12-13):
 * «فيه باركنج؟ وعايز أحجز بكرة الساعة ١٠:٣٠» reached the facility gate, the gate answered the parking
 * question, and the booking half was silently dropped — the patient thinks they may have booked.
 * The booking clause is carried out by the normal flow; the facility clause is answered by the gate.
 */
function splitFacilityClauses(text: string): { booking: string; facility: boolean } {
  const source = String(text ?? "");
  const subject = facilitySubjectIn(source);
  if (!subject) return { booking: source, facility: false };
  if (!/(?:أحجز|احجز|حجز|book)/i.test(source)) return { booking: source, facility: true };
  const parts = source
    .split(/(?<=[.!?؟])\s*|\s+و\s+|،\s*|,\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const kept = parts.filter((part) => !subject.re.test(part));
  const booking = kept.join(" ").trim();
  return { booking: booking || source, facility: true };
}

/**
 * The clock time a patient wrote, as "HH:MM", or null (2026-12-13). «خليها 6 المغرب» -> "18:00".
 */
function statedClockTime(text: string): string | null {
  if (!namesClockTime(text)) return null;
  const digits = String(text).replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  // A time with a colon or a period word wins over a bare number: «Monday 14 December at 6:00 PM»
  // was read as 14:00, because the day of the month came first (2026-12-13 live).
  const periodWords = "(الصبح|صباح\\S*|العصر|الظهر|الضهر|بالليل|بالعشية|المغرب|مساء\\S*|am|pm)";
  const withColon = digits.match(new RegExp(`(\\d{1,2}):(\\d{2})\\s*${periodWords}?`, "i"));
  const withPeriod = withColon ? null : digits.match(new RegExp(`(\\d{1,2})\\s*${periodWords}`, "i"));
  const bare = withColon || withPeriod ? null : digits.match(/(\d{1,2})(?::(\d{2}))?/i);
  if (!withColon && !withPeriod && !bare) return null;
  let hour: number;
  let minute: number;
  let period: string;
  if (withColon) {
    hour = Number(withColon[1]);
    minute = Number(withColon[2]);
    period = (withColon[3] ?? "").toLowerCase();
  } else if (withPeriod) {
    hour = Number(withPeriod[1]);
    minute = 0;
    period = (withPeriod[2] ?? "").toLowerCase();
  } else {
    hour = Number(bare![1]);
    minute = Number(bare![2] ?? "0");
    period = "";
  }
  if (/مساء|العصر|الضهر|الظهر|بالليل|بالعشية|المغرب|pm/.test(period) && hour < 12) hour += 12;
  if (/الصبح|صباح|am/.test(period) && hour === 12) hour = 0;
  if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * A time the engine has just told the patient is available is held for the booking attempt, whether
 * or not the reply asked for the name (2026-12-13 live). The hold used to exist only alongside a name
 * ask, so a reply like «الموعد ده متاح.» left the patient's next answer — their name — with nothing
 * to book against, and the patient was asked to say "yes" to a time they had already given.
 */
function holdAffirmedSlot(phone: string, clinicId: number, patientText: string, reply: unknown): void {
  try {
    if (typeof reply !== "string" || !reply) return;
    if (!/(?:متاح|available)/iu.test(reply)) return;
    const clock = statedClockTime(patientText);
    if (!clock) return;
    const row = getConversationState(phone, clinicId);
    if (!row) return;
    const ctx = (row.context ?? {}) as {
      proposedSlot?: { start_at: string; end_at: string };
      offeredSlots?: { day: string; times: string[] };
      awaitingNameForSlot?: boolean;
      awaitingServiceForSlot?: boolean;
      doctorName?: string | null;
      history?: Array<{ role: string; content: string }>;
    };
    // "Awaiting a name AND a slot is held" is the case that stands aside. Awaiting a name with no slot
    // held is exactly when the engine should establish one from what the patient just said
    // (2026-12-13: a patient who named a time while the provider was down lost the booking).
    if (ctx.proposedSlot || ctx.awaitingServiceForSlot) return;
    const clinic = getClinicById(clinicId);
    if (!clinic) return;
    // The day the patient is talking about, whatever form the engine named it in: their own words
    // first, then the day of the recorded offer, then the day named anywhere in the last few turns —
    // a reply that names a RANGE («open tomorrow from 9 to 10») leaves no offered day behind, and the
    // English path fell back to today because of it (2026-12-13).
    const dayFromHistory = (() => {
      const history = (ctx.history ?? []).slice(-8);
      const englishDay = (text: string): string | null => {
        const t = String(text ?? "");
        const today = todayInZone(clinic.tz);
        if (/\btomorrow\b/i.test(t)) {
          return new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        }
        if (/\btoday\b/i.test(t)) return today;
        return null;
      };
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const content = String(history[i]?.content ?? "");
        const named = parseTargetDate(content, clinic.tz)?.date ?? englishDay(content);
        if (named) return named;
      }
      return parseTargetDate(String(reply ?? ""), clinic.tz)?.date ?? englishDay(String(reply ?? ""));
    })();
    const day = parseTargetDate(patientText, clinic.tz)?.date ?? ctx.offeredSlots?.day ?? dayFromHistory;
    if (!day) return;
    const slot = slotAt(day, clock, clinic);
    const held = getActiveAppointmentByPhone(phone, clinicId);
    if (held && held.start_at === slot.start_at) return;
    if (!revalidateSlot(slot, clinic, ctx.doctorName ?? null)) return;
    ctx.proposedSlot = slot;
    upsertConversationState(phone, { state: row.state as never, context: ctx }, clinicId);
  } catch {
    // A hold is an optimisation for the next turn, never a reason to fail this one.
  }
}

/** The line the engine sends when the model itself could not answer. */
function isTransientReply(reply: unknown, lang: "ar" | "en"): boolean {
  return typeof reply === "string" && reply.trim() === transientReply(lang).trim();
}

/**
 * A booking request that names a time is served even when the model is down (2026-12-13). The patient
 * gave the engine everything it needs — a day and a clock time — and a provider 429 is our problem,
 * not theirs. The slot is held and the engine asks for the name in its own words, so the next turn
 * commits. Anything else keeps the handoff line: a question still needs a person.
 */
async function serveBookingRequestWhileModelDown(msg: MessageCreated, reply: unknown): Promise<unknown> {
  try {
    const text = String(msg.msgText ?? "");
    const lang: "ar" | "en" = /[\u0600-\u06FF]/.test(text) ? "ar" : "en";
    if (!isTransientReply(reply, lang)) return reply;
    // The name that answers the engine's own question, while the model is down: the slot is held, so
    // the booking is written here rather than left to a model that is not answering (2026-12-13).
    {
      const downClinic = getClinicById(eventClinicId(msg));
      const downRow = getConversationState(msg.phone, eventClinicId(msg));
      const downCtx = (downRow?.context ?? {}) as {
        proposedSlot?: { start_at: string; end_at: string };
        name?: string;
        doctorName?: string | null;
        history?: Array<{ role: string; content: string }>;
      };
      // The time the patient named earlier in this conversation: the session a failed turn leaves
      // behind does not always carry the hold, and the history still has what they asked for
      // (2026-12-13: «I want to book tomorrow at 5:30 PM» then the provider 429s, then the name).
      const fromHistory = (() => {
        if (!downClinic) return null;
        const history = (downCtx.history ?? []).slice(-8);
        for (let i = history.length - 1; i >= 0; i -= 1) {
          const said = String(history[i]?.content ?? "");
          const clock = statedClockTime(said);
          if (!clock) continue;
          const day = parseTargetDate(said, downClinic.tz)?.date ?? todayInZone(downClinic.tz);
          const candidate = slotAt(day, clock, downClinic);
          if (revalidateSlot(candidate, downClinic, downCtx.doctorName ?? null)) return candidate;
        }
        return null;
      })();
      const slotToBook = downCtx.proposedSlot ?? fromHistory;
      if (
        downClinic &&
        slotToBook &&
        !getActiveAppointmentByPhone(msg.phone, eventClinicId(msg)) &&
        isValidPatientName(text.trim()) &&
        !namesClockTime(text) &&
        !isBareYes(text)
      ) {
        const context = {
          ...(downRow?.context ?? {}),
          name: text.trim(),
          proposedSlot: slotToBook,
        } as never;
        await commitBooking(msg.phone, context, downClinic);
        const appt = getActiveAppointmentByPhone(msg.phone, eventClinicId(msg));
        upsertConversationState(
          msg.phone,
          { state: "done" as never, context: { ...(context as Record<string, unknown>), proposedSlot: undefined } },
          eventClinicId(msg),
        );
        const header = bookingDoneHeader(context as never, lang);
        return appt ? ensureConfirmationDetails(header, appt, downClinic, lang) : header;
      }
    }
    if (!/(?:احجز|أحجز|حجز|موعد|book|appointment)/iu.test(text)) return reply;
    const clinicId = eventClinicId(msg);
    const clinic = getClinicById(clinicId);
    if (!clinic) return reply;
    const clock = statedClockTime(text);
    if (!clock) return reply;
    const row = getConversationState(msg.phone, clinicId);
    const ctx = (row?.context ?? {}) as { offeredSlots?: { day: string }; proposedSlot?: unknown };
    if (ctx.proposedSlot) return reply;
    const day = parseTargetDate(text, clinic.tz)?.date ?? ctx.offeredSlots?.day ?? todayInZone(clinic.tz);
    const slot = slotAt(day, clock, clinic);
    if (!revalidateSlot(slot, clinic, null)) return reply;
    ctx.proposedSlot = slot;
    upsertConversationState(msg.phone, { state: (row?.state ?? "choosing_slot") as never, context: ctx }, clinicId);
    const label = dateLabel(day, lang);
    const time = formatTime12h(slot.start_at, lang);
    return lang === "en"
      ? `I have ${label} at ${time}. What name shall I put on the booking?`
      : `عندي ${label} الساعة ${time}. أحطه باسم مين؟`;
  } catch {
    return reply;
  }
}

/** The lines that promise a person will reply — the point at which a chat is handed to staff. */
const HANDOFF_PROMISE = /فريق العيادة|clinic team|passed (?:your|this) (?:question|message)|someone will reply|هيرد عليك حد/i;

/** A chat that has promised a human is inert: the held time and the name question are released,
 *  so nothing the patient types next can complete a booking behind the promise (2026-12-13). */
function clearHoldForHandoff(ctx: object): void {
  const c = ctx as Record<string, unknown>;
  c.handedOff = true;
  c.proposedSlot = undefined;
  c.offeredSlots = undefined;
  c.awaitingNameForSlot = false;
  c.awaitingServiceForSlot = false;
  c.nameAskCount = 0;
}

/** Record that this conversation has told the patient a person will reply (2026-12-13). */
function markHandedOff(phone: string, clinicId: number): void {
  try {
    const row = getConversationState(phone, clinicId);
    if (!row) return;
    const context = { ...(row.context ?? {}) } as Record<string, unknown>;
    clearHoldForHandoff(context);
    upsertConversationState(phone, { state: row.state as never, context }, clinicId);
  } catch {}
}

async function handleTextMessage(msg: MessageCreated): Promise<string> {
  const meta: { silentReason?: "takeover" | "skipped" } = {};
  // Taken before the turn so the facility gate can ask the database what this turn actually did,
  // instead of reading it out of the reply text (2026-12-13).
  const apptBeforeGate = snapshotAppointment(msg.phone, eventClinicId(msg));
  // The booking half of a mixed message is carried out first, with the facility clause taken out, so
  // the gate's composed answer can report a booking that really happened (2026-12-13).
  const split = splitFacilityClauses(String(msg.msgText ?? ""));
  const msgForInner = split.booking === String(msg.msgText ?? "") ? msg : { ...msg, msgText: split.booking };
  // A turn that throws outright still owes the patient an answer, and the hold below still has to run
  // (2026-12-13: a provider that drops the connection rather than returning a status leaves the turn
  // with nothing, and a patient who named a time lost the booking).
  let reply: string;
  try {
    reply = await withLlmTurnBudget(() => handleTextMessageInner(msgForInner, meta));
  } catch (err) {
    logger.warn({ err: (err as Error)?.message }, "the turn threw — answering with the handoff line");
    reply = transientReply(/[\u0600-\u06FF]/.test(String(msg.msgText ?? "")) ? "ar" : "en");
  }
  holdAffirmedSlot(msg.phone, eventClinicId(msg), String(msgForInner.msgText ?? ""), reply);
  reply = (await serveBookingRequestWhileModelDown(msg, reply)) as string;
  // A provider blip is not a handoff: the chat stays with the bot, and the model-down path may still
  // book a time the patient stated (2026-12-13).
  // A no-show turn must not contradict its own record, and must always offer to book again
  // (2026-12-13 live: one run said "there is no booking on file" on the very turn it marked the
  // appointment no_show, and two of three left the patient with nothing to do next).
  {
    const lang = /[\u0600-\u06FF]/.test(String(msg.msgText ?? "")) ? "ar" : "en";
    const markedNoShow =
      apptBeforeGate.attendance !== "no_show" &&
      snapshotAppointment(msg.phone, eventClinicId(msg)).attendance === "no_show";
    const saysNoBooking =
      /(?:مفيش موعد على الرقم ده|مفيش موعد على الرقم|no booking on file|no appointment on (?:this|that) number|there is no appointment)/iu.test(
        typeof reply === "string" ? reply : "",
      );
    if (typeof reply === "string" && (markedNoShow || saysNoBooking || /(?:مجتش الموعد|مسجل إنك مجتش|not attending|marked you as not attending)/iu.test(reply))) {
      const acknowledge =
        lang === "en"
          ? "Thanks for letting me know — I've marked that appointment as not attended."
          : "شكراً إنك قلت لي، سجلت إنك مجتش الموعد.";
      const offer =
        lang === "en" ? "Would you like me to book you a new appointment?" : "تحب أحجزلك ميعاد جديد؟";
      // The engine composes this turn, the way it composes the facility answer: the model's own
      // sentence is kept only when it carries emergency advice, and the offer is always appended
      // (2026-12-13 live, second driver: 3 of 5 replies had no rebook offer, one of them telling the
      // patient no appointment was on file on the very turn the row was marked no_show).
      const keepable =
        typeof reply === "string" && !saysNoBooking && /(?:طوارئ|مستشفى|إسعاف|emergency|hospital|A&E)/iu.test(reply)
          ? reply.trim()
          : "";
      reply = [keepable, acknowledge, offer].filter((part) => part.length > 0).join(" ");
    }
  }

  // A patient in pain reaches the clinic (2026-12-13 live). The decision is made on the OUTPUT, the
  // way the facility gate is: a word list on the message side was always narrower than how people
  // write («نازف من امبارح», "I broke my tooth", "I'm in a lot of pain" all slipped through). So the
  // model's own reply is the primary signal — if it answers about an emergency, a hospital, pain, or
  // tells the patient the doctor will answer at the visit, the turn is urgent — and the message-side
  // list is only a backstop.
  {
    const patientText = String(msg.msgText ?? "");
    const lang = /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en";
    const replyText = typeof reply === "string" ? reply : "";

    // 1. The reply says this is urgent — and "urgent" means it points at an emergency SERVICE.
    // A bare «فوراً» / "immediately" / "urgent" is not enough: live on 2026-12-14 (gemini) the reply
    // to "Do you treat sensitive teeth?" said the patient should come in soon, and that word alone
    // wrote an urgent row for a question about a service. The clinic's own word for an emergency is
    // a place to go, so that is what counts.
    const replySaysUrgent =
      /(?:طوارئ|مستشفى|إسعاف|اسعاف|حالة طارئة|عناية مركزة|أقرب مستشفى|emergency|hospital|A&E)/iu.test(
        replyText,
      );

    // 2. The message says this is urgent (backstop, deliberately broad).
    const messageSaysUrgent =
      /(?:نازف|نزيف|بينزف|بتنزف|وجع|بيوجعني|بتوجعني|وجعت|ألم|وجعان|وجعانة|بيعور|بيعورني|بتعور|عور|مضروب|ملتهب|مكسور|كسر|ورم|منتفخ|تورم|سخونية|سخونه|حرارة|حشو وقع|حادثة|مش قادر آكل|مش قادر انام|مش قادر أنام|\b(?:broke|broken|pain|painful|hurt|hurts|hurting|ache|aching|bleeding|blood|swollen|swelling|fever|injured|injury|emergency|knocked out|can't eat|can't sleep)\b)/iu.test(
        patientText,
      );

    // 3. Guards: a past injury and somebody else's pain are not this patient in pain — unless the
    // reply itself is about an emergency, in which case the reply wins.
    const pastTense = /(?:امبارح|أمبارح|امس|أمس|الشهر اللي فات|الشهر الماضي|من سنة|من زمان|yesterday|last week|last month|a while ago|years ago)/iu.test(
      patientText,
    );
    const thirdParty = /(?:صاحبي|صديقي|ابني|بنتي|والدتي|والدي|مراتي|جوزي|أخويا|اخويا|my friend|my son|my daughter|my wife|my husband|my mother|my father|my brother|my sister)/iu.test(
      patientText,
    );
    // The reply wins only when it actually points at an emergency service. A reply that merely talks
    // about pain is not enough to make somebody else's toothache, or a gym injury last month, into
    // this patient's emergency (2026-12-13 live — those two wrote rows they should not have).
    const replyPointsAtEmergency = /(?:طوارئ|مستشفى|إسعاف|اسعاف|emergency|hospital|A&E)/iu.test(replyText);
    const guarded = (pastTense || thirdParty) && !replyPointsAtEmergency;

    const urgent = !guarded && (replySaysUrgent || messageSaysUrgent);
    if (urgent) {
      const phoneKey = String(msg.phone ?? "").replace(/@.*$/, "");
      try {
        const already = getDbInstance()
          .prepare(
            "SELECT 1 AS one FROM notification WHERE clinic_id = ? AND phone = ? AND message = ? AND created_at >= ? LIMIT 1",
          )
          .get(eventClinicId(msg), phoneKey, patientText.slice(0, 500), new Date(Date.now() - 10 * 60_000).toISOString());
        // One message, one row (2026-12-13 live): the model failure had already written a "skipped"
        // row for this same message, so a pain message reached the clinic twice, once with no detail.
        getDbInstance()
          .prepare(
            "DELETE FROM notification WHERE clinic_id = ? AND phone = ? AND kind = 'skipped' AND created_at >= ? AND (detail IS NULL OR detail NOT LIKE '%urgent_symptom%')",
          )
          .run(eventClinicId(msg), phoneKey, new Date(Date.now() - 60_000).toISOString());
        if (!already) {
          createNotification({
            clinic_id: eventClinicId(msg),
            kind: "skipped",
            phone: phoneKey,
            message: patientText.slice(0, 500),
            bot_reply: replyText || null,
            detail: { reason: "urgent_symptom", signal: replySaysUrgent ? "reply" : "message" },
          });
        }
      } catch (err) {
        logger.warn({ err }, "urgent symptom could not be queued");
      }

      // 4. Every urgent reply acknowledges, says the clinic has been told, and offers the nearest
      // appointment. Emergency advice the model gave is kept — it is the right advice — and the offer
      // comes after it. A services list never goes out on an urgent turn.
      const emergencyAdvice = (replyText.match(
        /[^.؟\n]*(?:طوارئ|مستشفى|إسعاف|اسعاف|emergency|hospital|A&E|urgent care)[^.؟\n]*[.؟!]?/iu,
      )?.[0] ?? "").trim();
      const acknowledge =
        lang === "en"
          ? "I'm sorry you're going through that. I've told the clinic team, and they will get back to you here."
          : "حاسس بيك، وبلّغت فريق العيادة وهما هيتواصلوا معاك هنا.";
      const offer =
        lang === "en"
          ? "Would you like me to book you the nearest appointment?"
          : "تحب أحجزلك أقرب ميعاد؟";
      reply = [emergencyAdvice, acknowledge, offer].filter((part) => part.length > 0).join(" ");
    }
  }

  // A reply that asks for the name turn after turn is a loop, whatever branch wrote it (2026-12-13
  // live). The handoff replaces the REPLY, and the chat is handed off: a name that arrives after the
  // handoff line writes nothing (2026-12-13, verifier — the Arabic path booked the first offered time
  // behind the handoff). A turn where the patient gave a name is not counted, and one episode writes
  // one row.
  if (
    !meta.silentReason &&
    typeof reply === "string" &&
    /(?:your (?:full )?name|the name|what name|name to (?:confirm|complete)|اسم حضرتك|اسمك|الاسم)/i.test(reply)
  ) {
    try {
      const session = getSession(eventClinicId(msg), msg.phone);
      const patientText = String(msg.msgText ?? "");
      const patientGaveName =
        isValidPatientName(patientText.trim()) || /^(?:my name is|اسمي|أنا\s)/i.test(patientText.trim());
      const ctxLoop = session?.context as
        | {
            nameAsks?: number;
            nameLoopHandedOff?: boolean;
            name?: string;
            awaitingNameForSlot?: boolean;
            proposedSlot?: { start_at: string; end_at: string };
            offeredSlots?: { day: string; times: string[] };
          }
        | undefined;
      // A reply that asks for the name means a slot is being held, whether or not the model returned
      // one: if nothing is held and the patient just named a time, hold it here so the name they give
      // next has somewhere to land (2026-12-13 live — name first, no "yes", lost the booking 5 of 5).
      if (session && ctxLoop && !ctxLoop.awaitingNameForSlot) {
        const timeMatch = /(\d{1,2})[:.](\d{2})\s*(am|pm|ص|م)?/i.exec(patientText);
        if (timeMatch) {
          let hour = Number(timeMatch[1]);
          const minute = timeMatch[2];
          const marker = (timeMatch[3] ?? "").toLowerCase();
          if ((marker === "pm" || marker === "م") && hour < 12) hour += 12;
          if ((marker === "am" || marker === "ص") && hour === 12) hour = 0;
          const hhmm = `${String(hour).padStart(2, "0")}:${minute}`;
          const clinicRow = (() => {
            try {
              return getClinicById(eventClinicId(msg));
            } catch {
              return null;
            }
          })();
          // The day the patient names, then the day of the slot already held, and only then the day of
          // an older offer (2026-12-13): rebuilding from the offer alone moved a time the model had
          // validated for tomorrow onto today, and a wrong-day appointment is invisible until the visit.
          const day =
            parseTargetDate(patientText, clinicRow?.tz ?? "Africa/Cairo")?.date ??
            (ctxLoop.proposedSlot?.start_at ? String(ctxLoop.proposedSlot.start_at).slice(0, 10) : null) ??
            ctxLoop.offeredSlots?.day ??
            nowNaiveInZone(clinicRow?.tz || "Africa/Cairo").slice(0, 10);
          if (clinicRow) {
            const held = slotAt(day, hhmm, clinicRow);
            ctxLoop.proposedSlot = held;
            ctxLoop.awaitingNameForSlot = true;
            persistConversation(msg.phone, eventClinicId(msg), session);
          }
        }
      }
      if (session && ctxLoop && !ctxLoop.name && !patientGaveName) {
        const asks = Number(ctxLoop.nameAsks ?? 0) + 1;
        ctxLoop.nameAsks = asks;
        const lang = /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en";
        const handoffLine =
          lang === "en"
            ? "I don't have that information on file. I've passed your question to the clinic team so they can reply here."
            : "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
        if (asks > 3) {
          const firstOfEpisode = !ctxLoop.nameLoopHandedOff;
          ctxLoop.nameLoopHandedOff = true;
          // The promise of a person ends the booking attempt: the held time is released here, so a
          // later message cannot book on it (2026-12-13, verifier: the Arabic chat stayed in
          // collecting_details holding 15:30 behind the handoff line).
          clearHoldForHandoff(ctxLoop);
          ctxLoop.nameLoopHandedOff = true;
          persistConversation(msg.phone, eventClinicId(msg), session);
          // Stored as a neutral chat: the booking attempt is over, so the next message is not read
          // as an answer to a question the engine no longer holds a slot for (2026-12-13).
          try {
            upsertConversationState(
              msg.phone,
              { state: "welcome", context: ctxLoop as Record<string, unknown> },
              eventClinicId(msg),
            );
          } catch {}
          // One row per episode: the later messages of the same stuck conversation are the same
          // question, and a row each would be noise for the clinic.
          reply = firstOfEpisode ? queueMissingInformation(msg, lang) : handoffLine;
        } else {
          persistConversation(msg.phone, eventClinicId(msg), session);
        }
      }
    } catch (err) {
      logger.warn({ err }, "name-loop counter failed");
    }
  }

  // A question about a facility the clinic has no record of gets the staff handoff, never a guess
  // (2026-12-13): "is there parking?" was answered "Yes." with nothing behind it. This runs outside
  // the inner guard chain and only for short replies that carry no recorded fact.
  // A turn the provider never answered (or that staff took over) owns its own copy and its own row;
  // the facility gate does not rewrite a holding line (2026-12-13).
  if (!meta.silentReason && typeof reply === "string" && reply.trim()) {
    let facilityClinic: Clinic | null = null;
    try {
      facilityClinic = getClinicById(eventClinicId(msg));
    } catch {
      facilityClinic = null;
    }
    const patientText = String(msg.msgText ?? "");
    const verdict = guardFacilityReply(patientText, reply, facilityClinic, {
      lang: /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en",
      before: apptBeforeGate,
      after: snapshotAppointment(msg.phone, eventClinicId(msg)),
    });
    // A message that asked to book as well as asking about the facility: the booking half has its own
    // answer from the normal flow, and it must not be dropped (2026-12-13).
    const mixedBooking =
      split.facility &&
      split.booking !== String(msg.msgText ?? "") &&
      !facilitySubjectIn(reply);
    if (verdict.action === "handoff") {
      const handoff = queueMissingInformation(msg, /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en");
      reply = mixedBooking ? `${reply.trim()}\n${handoff}` : handoff;
    } else if (verdict.action === "composed") {
      // The engine's own words: what the database says this turn did, then one answer per subject.
      // The booking half's own answer leads when the message asked to book as well.
      reply = mixedBooking ? `${reply.trim()}\n${verdict.text}` : verdict.text;
      // One row per subject that had no record, so a second question is never silently dropped.
      for (const subjectId of verdict.unrecorded) {
        if (meta.silentReason) break;
        const queued = createNotification({
          clinic_id: eventClinicId(msg),
          kind: "skipped",
          phone: String(msg.phone ?? "").replace(/@.*$/, ""),
          message: String(msg.msgText ?? "").slice(0, 500),
          bot_reply: reply,
          detail: { reason: "unrecorded_facility_question", subject: subjectId },
        });
        if (queued === null) {
          logger.warn({ clinic_id: eventClinicId(msg), subject: subjectId }, "an unrecorded facility question could not be queued");
        }
      }
    }
  }
  // A day the parser cannot resolve asks which day even when the model answered conversationally
  // with no slot (2026-12-13): the refusal path was the only place that asked, so a chatty answer
  // silently fell back to today. A reply that already names a specific day, or that handed the
  // question to the clinic team, is left alone.
  if (typeof reply === "string" && reply.trim()) {
    const patientText = String(msg.msgText ?? "");
    const handedOff = /passed your (?:question|message) to the clinic team|بعتّ (?:سؤالك|رسالتك) لفريق العيادة|مش مسجلة عندي|don't have that information/i.test(
      reply,
    );
    let tz = "Africa/Cairo";
    try {
      tz = getClinicById(eventClinicId(msg))?.tz || tz;
    } catch {
      /* keep the default */
    }
    if (!handedOff && shouldAskWhichDay(patientText, reply, tz)) {
      reply = /[\u0600-\u06FF]/.test(patientText) ? ASK_WHICH_DAY.ar : ASK_WHICH_DAY.en;
    }
  }
  // A number that belongs to neither the clinic nor this patient never leaves the engine
  // (2026-12-11): the model can echo one it saw in the knowledge base or another patient's row.
  if (typeof reply === "string" && reply.trim()) {
    const clinicPhone = (() => {
      try {
        return getClinicById(eventClinicId(msg))?.phone ?? null;
      } catch {
        return null;
      }
    })();
    const scrubbed = scrubForeignPhones(reply, clinicPhone, msg.phone);
    if (scrubbed.found.length > 0) {
      logger.warn(
        { phone: maskPhone(msg.phone), clinic_id: eventClinicId(msg), replaced: scrubbed.found.length },
        "outbound reply named a phone number that is neither the clinic's nor this patient's — replaced",
      );
      reply = scrubbed.text;
    }
  }
  const text = String((msg as { msgText?: string }).msgText ?? "");
  // Run after the optional writer: it can shorten an otherwise useful answer into a dead end.
  // Do not interfere with explicit takeover or duplicate a provider-failure notification.
  if (!meta.silentReason && isBareInformationDeadEnd(reply)) {
    const lang = /[\u0600-\u06FF]/.test(text) ? "ar" : "en";
    return queueMissingInformation(msg, lang);
  }
  const said = typeof reply === "string" && reply.trim().length > 0;

  // A human is handling this chat: the bot stays out of it, but it is still visible in the queue.
  if (meta.silentReason === "takeover") {
    try {
      recordSilentMessage(msg, "takeover", text, said ? reply : null);
    } catch {
      journalSkippedTurn({
        clinic_id: eventClinicId(msg),
        phone: msg.phone.replace(/@.*$/, ""),
        reason: "takeover",
        text: text.slice(0, 500),
      });
    }
    if (said) return reply;
    // Silence on WhatsApp reads as a dead number (2026-12-10). The first message after staff take
    // the chat over gets one holding line; later ones stay silent while the takeover is set, so
    // staff still own the conversation.
    try {
      const clinicId = eventClinicId(msg);
      const phone = msg.phone.replace(/@.*$/, "");
      // The marker is a column of its own, not a key inside `context` (2026-12-11): the
      // conversation flow rewrites `context` every turn, and a marker kept there was dropped by
      // the patient's own history write, so this line repeated on every message.
      if (!takeoverHoldingSent(phone, clinicId)) {
        if (!markTakeoverHoldingSent(phone, clinicId)) {
          // A takeover held only in the in-memory session has no row yet; give the marker one.
          upsertConversationState(phone, { state: "escalate", context: {} }, clinicId);
          markTakeoverHoldingSent(phone, clinicId);
        }
        const lang = text && !/[\u0600-\u06FF]/.test(text) ? "en" : "ar";
        return lang === "en"
          ? "Your message reached the clinic team, and they will answer you here."
          : "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.";
      }
    } catch (err) {
      logger.warn({ err }, "could not record the takeover holding line");
    }
    return "";
  }

  // The model never answered (provider failure), so whatever went out is a holding line.
  // Staff should see the message that nobody really answered.
  if (meta.silentReason === "skipped") {
    recordSilentMessage(msg, "skipped", text, said ? reply : null);
    if (said) return reply;
  }

  if (said) return reply;

  // Nothing was said to this patient. Count it, show it, and still answer politely.
  const lang = text && !/[\u0600-\u06FF]/.test(text) ? "en" : "ar";
  recordSilentMessage(msg, "skipped", text);
  logger.error({ phone: maskPhone((msg as { phone?: string }).phone) }, "empty reply produced — recorded as skipped and sending the polite retry message");
  return transientReply(lang);
}

async function handleTextMessageInner(
  msg: MessageCreated,
  meta: { silentReason?: "takeover" | "skipped" } = {},
): Promise<string> {
  const activeClinic = getClinicById(eventClinicId(msg));
  if (!activeClinic) {
    return "العيادة لسه بتتجهز. جرّب تاني بعد شوية.";
  }
  const clinic = activeClinic;
  const tz = activeClinic.tz || "Africa/Cairo";
  const targetClinicId = activeClinic.id;

  // An appointment that ended and nobody attended to is marked before this turn is answered
  // (2026-12-13): the only writer of a no-show used to be the patient's own message, so a patient
  // who never turned up left the clinic's day list showing them coming. Lazy sweep, idempotent,
  // never throws into the reply.
  try {
    sweepOverdueAppointments(targetClinicId);
  } catch (err) {
    logger.warn({ err, clinic_id: targetClinicId }, "overdue no-show sweep failed");
  }

  // Snapshot what the database holds before this turn (2026-12-13): a reply that claims an
  // appointment was created, changed or cancelled is checked against reality before it is sent.
  const apptBefore = snapshotAppointment(msg.phone, targetClinicId);

  let conversation = getSession(activeClinic.id, msg.phone);
  let customer = getCustomerByPhone(msg.phone, activeClinic.id);
  const initialLang = (conversation?.context.language || customer?.language || "ar") as SupportedLanguage;
  let userText = clipInboundText(msg.msgText || "");
  // Franco-Arabic is Arabic in Latin letters: keep an Egyptian patient in the Arabic flow.
  const detectedLang: SupportedLanguage = isFrancoArabic(userText) ? "ar" : detectLanguage(userText, initialLang);

  if (!customer || customer.language !== detectedLang) {
    customer = upsertCustomer({ phone: msg.phone, language: detectedLang }, activeClinic.id);
  }
  if (conversation) {
    conversation.context.language = detectedLang;
  }

  // A chat that has promised the patient a person is inert (2026-12-13, verifier): nothing typed
  // here writes an appointment, and the answer is the same promise until staff pick it up.
  if (conversation && (conversation.context as { handedOff?: boolean }).handedOff) {
    return detectedLang === "en"
      ? "I've passed this to the clinic team — someone will reply here."
      : "بعتّ رسالتك لفريق العيادة وهيرد عليك حد هنا.";
  }

  // Guard: If human takeover is active, stay completely silent to prevent looping
  // Any form of the patient's id (2026-12-11): WhatsApp sends `...@c.us`, the dashboard and the
  // operator endpoints use the bare number. An exact-match read missed a row written under the
  // other form, so a takeover set from the dashboard did not silence the bot for JID messages.
  let persistedState = getConversationStateAnyForm(msg.phone, activeClinic.id);
  const isTakeover = conversation?.isHumanTakeover || persistedState?.human_takeover;
  if (isTakeover) {
    // A chat parked with staff returns to the bot when the patient comes back after a long
    // silence (HANDOFF_AUTO_RESUME_MINUTES, default 120 minutes, 0 = never). Without this a
    // patient who wrote once while staff were away could never be served again.
    const resumeAfter = autoResumeMinutes();
    if (persistedState?.context?.escalateReason !== "patient_requested_human" &&
        shouldAutoResume(persistedState?.last_interaction_at, new Date(), resumeAfter)) {
      logger.info({ phone: maskPhone(msg.phone), resumeAfter }, "handoff auto-resumed after idle window");
      setHumanTakeover(msg.phone, false, activeClinic.id);
      upsertConversationState(msg.phone, { state: "welcome", context: {} }, activeClinic.id);
      // The idle window ends the takeover conversation, so the "already greeted" marker goes with
      // it; otherwise a patient who escalated once is greeted once in three months (2026-12-11).
      clearTakeoverHolding(msg.phone, activeClinic.id);
      deleteSession(activeClinic.id, msg.phone);
      conversation = undefined;
      // Re-read after the resume (2026-12-11): the snapshot taken above still said "takeover", and
      // the guard below silenced the very message that brought the chat back. The returning
      // patient got an empty reply and only the next message reached the bot.
      persistedState = getConversationStateAnyForm(msg.phone, activeClinic.id);
    }
  }
  // The persisted flag counts too: after a restart, the in-memory session is gone but staff
  // still own this chat. Checking only the session let the bot talk over them.
  if (conversation?.isHumanTakeover || persistedState?.human_takeover) {
    // Every spelling of the same request, hamza or not (2026-12-11).
    const isFreshIntent = persistedState?.context?.escalateReason !== "patient_requested_human" &&
      isFreshBookingIntent(userText);
    // A patient asking to book while staff hold the chat used to hand the conversation back to the
    // bot without telling anyone (2026-12-13): the receptionist who was answering this patient lost
    // the chat mid-sentence and the bot started offering times over them. The takeover now holds.
    // Staff are told the patient wants to book, and staff end the takeover themselves.
    if (isFreshIntent) {
      try {
        createNotification({
          clinic_id: activeClinic.id,
          kind: "takeover",
          phone: msg.phone.replace(/@.*$/, ""),
          patient_name: customer?.name ?? null,
          message: userText.slice(0, 500),
          bot_reply: null,
          detail: { reason: "patient_wants_to_book_while_held" },
        });
      } catch (err) {
        logger.warn({ err, phone: maskPhone(msg.phone) }, "could not alert staff that a held patient wants to book");
      }
    }
    {
      logger.info({ phone: maskPhone(msg.phone) }, "🤫 Human takeover active — suppressing bot reply to prevent looping");
      meta.silentReason = "takeover";
      if (conversation) {
        conversation.msgs.push({ role: "user", content: userText });
      }
      try {
        const db = getDbInstance();
        const pState = getConversationState(msg.phone, activeClinic.id);
        const history = (pState?.context?.history as any[]) || (conversation?.msgs ? [...conversation.msgs] : []);
        if (!history.some((m) => m.content === userText && m.role === "user")) {
          history.push({ role: "user", content: userText });
        }
        const newCtx = { ...(pState?.context || {}), history };
        // Every id form (2026-12-11): a bare-number message used to miss a row keyed by the JID and
        // the patient's history was dropped on the floor.
        const idForms = phoneIdForms(msg.phone);
        db.prepare(
          `UPDATE conversation_state
           SET context = ?, last_interaction_at = ?
           WHERE clinic_id = ? AND customer_id IN (${idForms.map(() => "?").join(", ")})`
        ).run(
          JSON.stringify(newCtx),
          new Date().toISOString(),
          activeClinic.id,
          ...idForms,
        );
      } catch (err) {
        logger.warn({ err, phone: maskPhone(msg.phone) }, "Failed to persist user message in takeover mode");
      }
      return "";
    }
  }

  // An explicit request for a person is an action, not model-generated copy.
  if (requestsClinicStaff(userText)) {
    const reply = transientReply(detectedLang);
    const state = getConversationState(msg.phone, targetClinicId);
    const history = (conversation?.msgs ?? state?.context?.history ?? []) as Array<{ role: string; content: string }>;
    getDbInstance().transaction(() => {
      upsertConversationState(msg.phone, {
        state: "escalate",
        context: { ...(state?.context ?? {}), language: detectedLang, escalateReason: "patient_requested_human",
          history: [...history, { role: "user", content: userText }, { role: "assistant", content: reply }] },
      }, targetClinicId);
      setHumanTakeover(msg.phone, true, targetClinicId);
      markTakeoverHoldingSent(msg.phone, targetClinicId);
      const id = createNotification({ clinic_id: targetClinicId, kind: "takeover",
        phone: msg.phone.replace(/@.*$/, ""), patient_name: customer?.name ?? null,
        message: userText.slice(0, 500), bot_reply: reply, detail: { reason: "patient_requested_human" } });
      if (id === null) throw new Error("could not queue patient-requested handoff");
    })();
    deleteSession(targetClinicId, msg.phone);
    return reply;
  }

  const factReply = clinicFactReply(activeClinic, userText, detectedLang);
  if (factReply) {
    // A factual answer neither books nor commits a pending change. Explicitly abandoning an
    // existing reschedule before asking a fact still clears that draft.
    if (/(?:خلاص سيبك|never mind|forget it)/i.test(userText)) {
      const ctx = conversation?.context ?? persistedState?.context;
      if (ctx) {
        const next = { ...ctx, rescheduleDraft: null, pendingReschedule: null };
        if (conversation) { Object.assign(conversation.context, next); persistConversation(msg.phone, targetClinicId, conversation); }
        else if (persistedState) upsertConversationState(msg.phone, { state: persistedState.state, context: next }, targetClinicId);
      }
    }
    return factReply;
  }

  if (!looksLikeBookingRequest(userText) &&
      /(?:بقالي.{0,40}(?:بستن[ىي]|مستن[ىي])|محدش (?:رد|بيرد)|(?:مستن[ىي]|بستن[ىي]).{0,30}(?:رد|امبارح)|\b(?:waiting (?:for (?:a |an )?(?:reply|response)|since|.{1,35}\bfor (?:a |an )?(?:reply|response))|nobody (?:answers|replied)|no one (?:answers|replied))\b)/i.test(normalizeArabicLetters(userText))) {
    return detectedLang === "en" ? "Sorry you had to wait. What can I help you with?" : "معلش على التأخير. أقدر أساعدك في إيه؟";
  }

  // A bare hello is a complete request. Render the invitation here so neither model can omit it.
  const insurance = /\b(?:insurance|insurer)\b|تامين/i.test(normalizeArabicLetters(userText));
  if (insurance && !isCancelIntent(userText) && !isRescheduleIntent(userText) && !requestsBookingOpenings(userText)) {
    const recorded = matchLocalKnowledge(userText, targetClinicId)?.trim();
    if (recorded && !isBareInformationDeadEnd(recorded) && (detectedLang === "ar" || !/[\u0600-\u06FF]/.test(recorded))) return recorded;
    // A saved policy in the other language still goes through the translation path. Unrecorded
    // policies never need a guess from the model, and the team gets a real dashboard item.
    if (!recorded || isBareInformationDeadEnd(recorded)) return queueMissingInformation(msg, detectedLang);
  }
  const greeting = normalizeArabicLetters(userText).replace(/[!?.؟، ]+$/, "");
  const salam = /^(?:و?عليكم السلام|السلام عليكم)(?: ورحمه? الله(?: وبركاته)?)?$/i.test(greeting);
  // Every greeting-only opening, in both languages (2026-12-13). «سلام» and "good morning" were not
  // on this list, so they went to the model, which answered with a greeting and no question — the
  // one thing a receptionist never does.
  if (salam || isGreetingOnly(userText)) {
    const storedHistory = persistedState?.context?.history;
    const seen = !!conversation?.msgs.some((turn) => turn.role === "assistant" && turn.content.trim()) ||
      (Array.isArray(storedHistory) && storedHistory.some((turn) => turn?.role === "assistant" && String(turn.content ?? "").trim()));
    const name = toEnglishClinicName(activeClinic.name, activeClinic);
    const replyLang = /[\u0600-\u06FF]/.test(userText) ? "ar" : "en";
    const arHello = salam ? "وعليكم السلام" : /صباح/.test(greeting) ? "صباح النور" : /مساء/.test(greeting) ? "مساء النور" : "أهلاً بيك";
    const arWelcome = !seen && activeClinic.name ? (arHello === "أهلاً بيك" ? ` في ${activeClinic.name}` : `، أهلاً بيك في ${activeClinic.name}`) : "";
    const enHello = /^good (?:morning|afternoon|evening)/i.test(userText.trim())
      ? userText.trim().replace(/[!.? ]+$/, "")
      : "Hi";
    const reply = replyLang === "ar"
      ? `${arHello}${arWelcome}. أقدر أساعدك في إيه؟`
      : seen ? `${enHello}, how can I help?` : `${enHello}, welcome to ${name}. How can I help?`;
    const history = (conversation?.msgs ?? persistedState?.context?.history ?? []) as Array<{ role: "user" | "assistant"; content: string }>;
    const turns = [{ role: "user" as const, content: userText }, { role: "assistant" as const, content: reply }];
    if (conversation) {
      conversation.msgs.push(...turns);
      persistConversation(msg.phone, targetClinicId, conversation);
    } else {
      upsertConversationState(msg.phone, { state: persistedState?.state ?? "welcome",
        context: { ...(persistedState?.context ?? {}), language: replyLang, history: [...history, ...turns] } }, targetClinicId);
    }
    return reply;
  }

  // A patient asking for their data to be deleted: the clinic hears it, the bot deletes nothing
  // (2026-12-13).
  if (isDataDeletionRequest(userText)) {
    const reply = deletionRequestReply(detectedLang);
    createNotification({
      clinic_id: activeClinic.id,
      kind: "data_deletion_request",
      phone: msg.phone,
      patient_name: customer?.name ?? null,
      message: String(msg.msgText ?? "").slice(0, 500),
      bot_reply: reply,
      detail: { reason: "patient_requested_erasure" },
    });
    const priorHistory = (conversation?.msgs ?? persistedState?.context?.history ?? []) as Array<{ role: "user" | "assistant"; content: string }>;
    const deleteTurns = [{ role: "user" as const, content: userText }, { role: "assistant" as const, content: reply }];
    if (conversation) {
      conversation.msgs.push(...deleteTurns);
      persistConversation(msg.phone, targetClinicId, conversation);
    } else {
      upsertConversationState(msg.phone, {
        state: persistedState?.state ?? "welcome",
        context: { ...(persistedState?.context ?? {}), language: detectedLang, history: [...priorHistory, ...deleteTurns] },
      }, targetClinicId);
    }
    return reply;
  }

  // A patient who declines gets a closing line and nothing else: no handoff, no queue entry, no
  // promise of a reply (2026-12-13 verifier, 19 of 24 runs escalated).
  if (isPureDecline(userText)) {
    const closing = closingLine(detectedLang);
    const priorHistory = (conversation?.msgs ?? persistedState?.context?.history ?? []) as Array<{ role: "user" | "assistant"; content: string }>;
    const declineTurns = [{ role: "user" as const, content: userText }, { role: "assistant" as const, content: closing }];
    if (conversation) {
      conversation.msgs.push(...declineTurns);
      persistConversation(msg.phone, targetClinicId, conversation);
    } else {
      upsertConversationState(msg.phone, {
        state: persistedState?.state ?? "welcome",
        context: { ...(persistedState?.context ?? {}), language: detectedLang, history: [...priorHistory, ...declineTurns] },
      }, targetClinicId);
    }
    return closing;
  }

  // Automated Reminder Attendance Acknowledgment & Clinical Confirmation (US2 / Phase 4)
  const cleanMsg = userText.trim();
  const isAckReply =
    /^(تأكيد|تاكيد|تأكيد الحضور|تاكيد الحضور|تأكيد الحجز|تاكيد الحجز|تم التأكيد|تم التاكيد|أكد الموعد|اكد الموعد|حاضر|ان شاء الله حاضر|ان شاء الله هاجي|تمام هاجي|تمام|موافق|أيوة|ايوه|نعم|حاضر ان شاء الله|اكيد)$/i.test(
      cleanMsg
    ) ||
    /^(تأكيد|تاكيد|حاضر|هاجي|مؤكد|تمام جاى|تمام جاي)/i.test(cleanMsg) ||
    /^(confirm|confirmed|yes|i will attend|will attend|attending|sure|ok|okay)/i.test(cleanMsg);

  // «مش هقدر أجي» with the hamza the patient actually types, «مش جاي», and the English people write
  // rather than the English a form would (2026-12-13): none of these were recognised, so a patient
  // saying they could not come left the appointment standing and the clinic was never told.
  const isNoShowReply =
    /^(?:ولكنني لم احضر|ولكني لم احضر|لم احضر|لم أحضر|ما حضرت|ما جيت|مش هاجي|مش هاجى|مش هقدر اجي|مش هقدر أجي|مش هقدر احضر|مش هقدر أحضر|مش هعرف اجي|مش هعرف أجي|مش جاي|مش جاى|مش جاية|مش هجيب|اعتذر عن الحضور|اعتذر مش جاي|للاسف مش هقدر|اعتذر)[\s.!،؟]*$/i.test(
      cleanMsg
    ) ||
    /^(?:i can'?t make it|i can not make it|i won'?t be able to come|i won'?t be able to make it|can'?t come|cannot come|not coming|cancel|cannot attend|can'?t attend|won'?t make it|will not attend|unable to attend|i won'?t attend)[\s.!]*$/i.test(
      cleanMsg
    );

  // A patient warning that they are on the way but late is not a decline (2026-12-13): it was not
  // recognised at all, and the front desk is the one place it matters.
  const isLateReply =
    /^(?:هتأخر|هأتأخر|هتاخر|هأتاخر|هتأخر عليكم|هتأخر عليكو|هأتأخر عليكم|جاي متأخر|جاية متأخرة|متأخر شوية|هتأخر شوية|انا جاي متأخر|أنا جاي متأخر)(?:\s+شوية|\s+عليكم|\s+عليكو|\s+يا\s+دكتور)?[\s.!،؟]*$/i.test(
      cleanMsg
    ) ||
    /^(?:i'?ll be late|i will be late|i'?m running late|running late|i'?m going to be late|i'?ll be a bit late|i'?ll be a little late|be late|a bit late)[\s.!]*$/i.test(
      cleanMsg
    );

  // Wall clock in clinic local time (e.g. "2026-10-04T23:50:00")
  const nowWallClock = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  })
    .format(new Date())
    .replace(", ", "T");

  // Handle patient reporting they didn't attend or declining
  if (isNoShowReply) {
    const db = getDbInstance();
    const active = getActiveAppointmentByPhone(msg.phone, targetClinicId);
    if (active) {
      const nowIso = new Date().toISOString();
      // A patient who says «مش هقدر أجي» before the appointment is cancelling, not failing to turn
      // up (2026-12-13). The slot goes back on the calendar and the clinic is told it is a
      // cancellation; marking a future booking as a no-show kept the slot held and told the patient
      // we had recorded that they did not come, for an appointment that had not happened yet.
      const nowNaive = nowNaiveInZone(activeClinic.tz || "Africa/Cairo");
      if (active.start_at > nowNaive) {
        cancelAppointmentById(active.id);
        writeAudit({
          appointment_id: active.id,
          clinic_id: activeClinic.id,
          phone: msg.phone,
          action: "cancel",
          event_source: "whatsapp",
          detail: { reason: "patient_cannot_attend", start_at: active.start_at, reported_at: nowIso },
        });
        createNotification({
          clinic_id: activeClinic.id,
          kind: "cancellation",
          phone: msg.phone,
          patient_name: active.name ?? null,
          message: String(msg.msgText ?? "").slice(0, 500),
          bot_reply: null,
          detail: { reason: "patient_cannot_attend", appointment_id: active.id, start_at: active.start_at },
        });
        const dayLabel = dateLabel(active.start_at, detectedLang, nowNaive);
        const timeLabel = formatTime12h(active.start_at, detectedLang);
        return detectedLang === "en"
          ? `Done — I've cancelled your appointment for ${dayLabel} at ${timeLabel}, and the slot is free again. If you'd rather move it than cancel, just say so.`
          : `تمام، ألغيت موعدك يوم ${dayLabel} الساعة ${timeLabel}، والوقت بقى متاح تاني. لو تحب تأجله بدل ما تلغيه قول لي.`;
      }
      updateAppointmentAttendance(active.id, "no_show");
      writeAudit({
        appointment_id: active.id,
        clinic_id: activeClinic.id,
        phone: msg.phone,
        action: "no_show",
        event_source: "whatsapp",
        detail: { attendance: "patient_reported_no_show", reported_at: nowIso },
      });
      // The front desk hears about it: a freed slot is theirs to fill, and a dashboard nobody is
      // looking at is not a notification (2026-12-13).
      createNotification({
        clinic_id: activeClinic.id,
        kind: "no_show_notice",
        phone: msg.phone,
        patient_name: active.name ?? null,
        message: String(msg.msgText ?? "").slice(0, 500),
        bot_reply: null,
        detail: { reason: "patient_cannot_attend", appointment_id: active.id, start_at: active.start_at, attendance: "no_show" },
      });
      if (detectedLang === "en") {
        return noShowAcknowledgement(active.name, "en");
      }
      return noShowAcknowledgement(active.name, "ar");
    }
    // No booking on this number: a relative may have booked for them, so the front desk still hears
    // it rather than the patient being told nothing happened (2026-12-13).
    createNotification({
      clinic_id: activeClinic.id,
      kind: "cancellation",
      phone: msg.phone,
      patient_name: null,
      message: String(msg.msgText ?? "").slice(0, 500),
      bot_reply: null,
      detail: { reason: "no_booking_on_this_number" },
    });
    return detectedLang === "en"
      ? "Thanks for telling us. I can't find a booking under this number, so I've let the clinic know — if it was booked under a different number or name, they'll sort it out here."
      : "شكراً إنك قلت لنا. مفيش حجز مسجل على الرقم ده، فبلغت العيادة — لو الحجز باسم أو رقم تاني هما هيتصرفوا معاك هنا.";
  }

  // A patient who warns they are late: recorded as its own thing, never as a decline, and the front
  // desk is told before the patient walks in (2026-12-13).
  if (isLateReply) {
    const active = getActiveAppointmentByPhone(msg.phone, targetClinicId);
    if (active) {
      const nowIso = new Date().toISOString();
      writeAudit({
        appointment_id: active.id,
        clinic_id: activeClinic.id,
        phone: msg.phone,
        action: "late_notice",
        event_source: "whatsapp",
        detail: { reported_at: nowIso, start_at: active.start_at, reason: "patient_running_late" },
      });
      createNotification({
        clinic_id: activeClinic.id,
        kind: "late_notice",
        phone: msg.phone,
        patient_name: active.name ?? null,
        message: String(msg.msgText ?? "").slice(0, 500),
        bot_reply: null,
        detail: { reason: "patient_running_late", appointment_id: active.id, start_at: active.start_at },
      });
      return detectedLang === "en"
        ? "Thanks for telling me. I've let the clinic know you're on your way and may be a little late. If you'll be more than half an hour late, tell me."
        : "تمام، بلغت الاستقبال إنك جاي متأخر. لو التأخير هيبقى أكتر من نص ساعة قولّي.";
    }
  }

  // Handle patient confirming attendance. A bare "yes"/"ok"/"تمام" only means "I'll attend" when we
  // actually sent this patient a reminder; otherwise it is an answer inside a booking or
  // cancellation conversation and must reach the normal flow.
  const hasSentReminder = (phone: string): boolean => {
    try {
      const row = getDbInstance()
        .prepare(
          `SELECT 1 FROM reminder r JOIN appointment a ON a.id = r.appointment_id
           WHERE a.phone = ? AND a.clinic_id = ? AND a.status = 'confirmed' AND r.status = 'sent' LIMIT 1`,
        )
        .get(phone, targetClinicId);
      return Boolean(row);
    } catch {
      return false;
    }
  };
  if (isAckReply && hasSentReminder(msg.phone)) {
    const db = getDbInstance();
    let active = getActiveAppointmentByPhone(msg.phone, targetClinicId, nowWallClock);
    if (!active && (msg as any).contactPhone) {
      active = getActiveAppointmentByPhone((msg as any).contactPhone, targetClinicId, nowWallClock);
    }
    if (!active) {
      // Fallback: check most recent active appointment regardless of time
      active = getActiveAppointmentByPhone(msg.phone, targetClinicId);
    }

    if (active) {
      const apptDate = active.start_at.slice(0, 10);
      const apptTime = formatTime12h(active.start_at, detectedLang);
      const todayDate = todayInZone(tz);
      const isToday = apptDate === todayDate;
      const dateDisplay = dateLabel(active.start_at, detectedLang, todayDate);
      const docName = active.doctor_name
        ? (detectedLang === "en"
            ? `Dr. ${active.doctor_name.replace(/^د\.?\s*/, "")}`
            : `د. ${active.doctor_name.replace(/^د\.?\s*/, "")}`)
        : "";
      const doctorStr = docName
        ? detectedLang === "en"
          ? ` with ${docName}`
          : ` مع ${docName}`
        : "";

      // Check if slot has ALREADY elapsed by more than 45 minutes
      let isElapsed = false;
      try {
        const slotTimeMs = new Date(naiveToUtc(active.start_at, tz)).getTime();
        const nowMs = Date.now();
        if (nowMs - slotTimeMs > 45 * 60 * 1000) {
          isElapsed = true;
        }
      } catch {
        if (active.start_at < nowWallClock) isElapsed = true;
      }

      if (isElapsed) {
        if (detectedLang === "en") {
          return `Welcome, ${active.name || "valued patient"}.\nPlease note that your appointment on (${dateDisplay} at ${apptTime})${doctorStr} has already passed.\n\nIf you would like to book a new appointment, simply reply "book appointment" and I will be happy to help.`;
        }
        return `أهلاً يا ${active.name || "أستاذنا"}. موعدك ({dateDisplay} الساعة ${apptTime})${doctorStr} كان خلص. لو تحب نحجزلك ميعاد جديد قولّي.`;
      }

      // Slot is upcoming or right now (within arrival window)
      const nowIso = new Date().toISOString();
      updateAppointmentAttendance(active.id, "arrived");
      db.prepare(
        "UPDATE reminder SET status = 'acknowledged', run_after = ? WHERE appointment_id = ?"
      ).run(nowIso, active.id);
      writeAudit({
        appointment_id: active.id,
        clinic_id: activeClinic.id,
        phone: msg.phone,
        action: "confirm",
        event_source: "whatsapp",
        detail: {
          attendance: "confirmed_by_patient",
          acknowledged_at: nowIso,
          attendance_status: "arrived",
        },
      });

      if (detectedLang === "en") {
        const enClinicName = clinic.name_en || clinic.name;
        const enClinicAddr = clinic.address_en || clinic.address;
        return `Your attendance has been confirmed successfully, ${active.name || "valued patient"}.\n\nWe look forward to seeing you at your scheduled appointment (${dateDisplay} at ${apptTime})${doctorStr} at ${enClinicName}.\nAddress: ${enClinicAddr}.\nWe wish you great health and wellness.`;
      }
      return `تم تأكيد حضورك يا ${active.name || "أستاذنا"}. مستنيينك ${dateDisplay} الساعة ${apptTime}${doctorStr} في ${activeClinic.name}.\nالعنوان: ${activeClinic.address}.`;
    }
  }

  // Fast Knowledge Base Match before LLM (US4 - Fast FAQ Response)
  const cleanUserText = userText;
  const isBookingIntent =
    /(عايز احجز|عاوز احجز|احجزلي|احجز لي|حجز موعد|حجز كشف|كشف جديد|حجز ميعاد|معاد جديد|استفسر عن المواعيد|استفسار عن المواعيد|المواعيد المتاح[ةه]|مواعيد الكشف|مواعيد بكره|المواعيد بكره|مواعيد غدا|مواعيد غداً|مواعيد النهارده|مواعيد اليوم|فاضي بكره|متاح بكره|فاضي النهارده|متاح النهارده|book|appointment|schedule|consultation|available|slot)/i.test(
      cleanUserText
    ) ||
    (/(بكره|بكرة|غدا|غداً|النهارده|النهاردة|اليوم|بعد بكره|بعد بكرة|today|tomorrow)/i.test(cleanUserText) &&
      /(موعد|ميعاد|مواعيد|كشف|حجز|متاح|فاضي|ساعة|ساعه|book|slot|time|available)/i.test(cleanUserText));
  if (
    !isBookingIntent &&
    (!conversation || conversation.state === "welcome" || conversation.state === "done")
  ) {
    const kbAnswer = matchLocalKnowledge(userText, activeClinic.id);
    if (kbAnswer) {
      if (detectedLang === "en" && /[\u0600-\u06FF]/.test(kbAnswer)) {
        // Do not return raw Arabic answers to an English speaker! Let the LLM handle it with proper English translation.
      } else {
        logger.info(
          { phone: maskPhone(msg.phone), answerLength: kbAnswer.length },
          "⚡ answered directly from knowledge base (fast match)"
        );
        const followUp =
          detectedLang === "en"
            ? "If you would like to book an appointment or inquire about anything else, I am always at your service."
            : "لو تحب تحجز موعد أو تستفسر عن أي شيء تاني أنا في خدمتك دائماً.";
        const reply = `${kbAnswer}\n\n${followUp}`;
        return reply;
      }
    }
  }

  // What the patient holds before this turn writes anything (2026-12-11 round 29). A move can be
  // recorded on a context object that is replaced before the reply is built, so the reply reads the
  // before/after pair from the calendar itself.
  const heldAtTurnStart = getActiveAppointmentByPhone(msg.phone, activeClinic.id)?.start_at;

  if (!conversation) {
    const persistedState = getConversationStateAnyForm(msg.phone, activeClinic.id);
    const humanTakeover = persistedState?.human_takeover ?? false;

    conversation = new Conversation({
      llm: async (msgs) => {
        const currentClinic = getClinicById(activeClinic.id) ?? activeClinic;
        const active = getActiveAppointmentByPhone(msg.phone, currentClinic.id);
        const convLang = conversation?.context.language || detectedLang;
        const activeContext = active
          ? (convLang === "en"
              ? `\nThe patient has an existing confirmed appointment: ${active.start_at} booked under the name ${active.name || "Patient"}. If they ask to cancel: first ask them to confirm ("cancel your appointment on <date> at <time>?"). Only after an explicit yes reply with action "cancel-booking". Never say it is cancelled in any other action. If they ask to reschedule: agree a new available slot, then use action "reschedule-booking" with that slot.`
              : `\nالمريض لديه موعد حالي مسجل: ${active.start_at} باسم ${active.name || "المريض"} (حالة: مؤكد). لو طلب الإلغاء: اطلب منه يأكد الأول ("تحب ألغي موعدك يوم <التاريخ> الساعة <الوقت>؟")، وبعد "أيوه" صريحة فقط رد بـ action "cancel-booking". ممنوع تقول إنه اتلغى في أي action تاني. لو طلب التأجيل: اتفق على ميعاد جديد متاح وبعدها action "reschedule-booking" مع الـ slot.`)
          : (convLang === "en"
              ? "\nNo appointment is on file for this phone number. If they ask to cancel or reschedule, tell them there is no booking under this number and offer to book a new one; never ask them for a booking number or details of a booking that does not exist."
              : "\nمفيش أي حجز مسجل على رقم المريض ده. لو طلب إلغاء أو تأجيل، قول له إن مفيش حجز مسجل على الرقم ده واعرض عليه يحجز جديد؛ وممنوع تطلب منه رقم حجز أو تفاصيل حجز مش موجود.");
        const lastUserMsg = [...msgs].reverse().find((m) => m.role === "user")?.content || "";
        const timeGuidance = detectTimeInquiry(
          lastUserMsg,
          currentClinic,
          currentClinic.tz,
          convLang,
          carriedRequestDay(msgs, currentClinic.tz),
        );
        // A time already on the table must be named by the model in the patient's own words, or it
        // answers «اليوم» about a slot two days out (live, 2026-12-10).
        const proposedSlotContext = renderProposedSlotContext(conversation?.context.proposedSlot, convLang);
        // If the patient narrowed or repeated without choosing, the offered list is spent: the
        // model is told to offer ONE time and ask yes/no instead of reprinting it (2026-12-12).
        const narrowedNoPick =
          Boolean(conversation?.context.offeredSlots) &&
          !appointmentTime(lastUserMsg) &&
          (isBareYes(lastUserMsg) ||
            /(الصبح|الصبحية|الصباح|بالليل|المساء|بعد الضهر|بعد الظهر|بكرة|النهاردة|النهارده|أي يوم|اي يوم|السبت|الأحد|الاحد|الاثنين|الإثنين|الثلاثاء|الأربعاء|الاربعاء|الخميس|الجمعة|morning|evening|afternoon|tomorrow|today|any day|saturday|sunday|monday|tuesday|wednesday|thursday|friday)/i.test(
              lastUserMsg,
            ));
        const offeredContext = renderOfferedSlotsContext(
          conversation?.context.offeredSlots,
          convLang,
          narrowedNoPick,
        );
        // The patient's own time must reach the model (2026-12-11 live run): the slot list is
        // capped at the earliest few, so «6 المغرب» was answered with three morning times and once
        // with the false claim that the clinic is closed at 18:00. Compute the exact slot they
        // named and state it as a fact, available or not.
        const namedClockRaw = appointmentTime(lastUserMsg);
        // «طيب 6:20» carries no am/pm: read as 06:20 it is outside hours, and the patient was told
        // «الساعة 6:20 صباحاً محجوزة» about the evening time they meant. An ambiguous hour builds no
        // fact at all; the model asks, as it does for a missing day.
        const namedClock = namedClockRaw && (namedClockRaw.period !== null || namedClockRaw.hour > 12) ? namedClockRaw : null;
        let namedSlotContext = "";
        // Reset every turn: the fact belongs to the message in hand, never to the next one.
        if (conversation) (conversation.context as any).namedTimeFact = undefined;
        if (namedClock) {
          const h24 =
            namedClock.period === "am"
              ? namedClock.hour % 12
              : namedClock.period === "pm"
                ? (namedClock.hour % 12) + 12
                : namedClock.hour;
          const hhmm = `${String(h24).padStart(2, "0")}:${String(namedClock.minute).padStart(2, "0")}`;
          // No day in this message? The day the patient was already talking about, not today: on a
          // Friday «6 المغرب» was checked against today (closed) and the bot told them the time was
          // unavailable while the clinic was open at 18:00 tomorrow.
          const explicitDay = parseTargetDate(lastUserMsg, currentClinic.tz)?.date ?? null;
          const carriedDay = carriedRequestDay(msgs, currentClinic.tz) ?? null;
          const namedDay = explicitDay ?? carriedDay;
          const free =
            !!namedDay &&
            listAvailableSlots(namedDay, currentClinic, conversation?.context.doctorName ?? null).some(
              (sl) => sl.start_at.slice(0, 10) === namedDay && sl.start_at.slice(11, 16) === hhmm,
            );
          const label = formatTime12h(`${namedDay ?? todayInZone(currentClinic.tz)}T${hhmm}:00`, convLang);
          if (!namedDay) {
            // No day anywhere in the thread: ask which day instead of judging the time against
            // today, which is how a bare «6 المغرب» on a Friday read as "the clinic is closed".
            if (conversation) (conversation.context as any).namedTimeFact = undefined;
            namedSlotContext = `==== الوقت اللي المريض طلبه ====\n• المريض طلب ${label} من غير ما يحدد يوم. اسأله يقصد أنهي يوم قبل أي كلام عن متاح أو مش متاح، ومتقولش إن العيادة مقفولة.`;
          } else {
          // «محجوزة» may only be said about a time that is actually occupied. A time off the slot
          // grid (21:45 in a 20-minute grid) is not booked, and calling it booked is a lie the
          // patient can catch at the desk (2026-12-11, found by the reminder test).
          const taken =
            !!namedDay &&
            listAppointments({ clinicId: activeClinic.id }).some(
              (a) => a.start_at.slice(0, 10) === namedDay && a.start_at.slice(11, 16) === hhmm && a.status !== "cancelled",
            );
          if (conversation) (conversation.context as any).namedTimeFact = { label, free, taken };
          namedSlotContext = free
            ? `==== الوقت اللي المريض طلبه ====\n• المريض طلب ${label} يوم ${namedDay}: متاح. أكد له الساعة دي بنفسها واسأله عن اسمه، ومتعرضش مواعيد تانية بدالها.`
            : `==== الوقت اللي المريض طلبه ====\n• المريض طلب ${label} يوم ${namedDay}: مش متاح أو خارج ساعات العمل. قول له إنها مش متاحة واعرض أقرب مواعيد حقيقية، ومتقولش إن العيادة مقفولة في وقت هي فيه مفتوحة.`;
          }
        }
        const ragContext = [activeContext, proposedSlotContext, offeredContext, timeGuidance, knowledgeContext(currentClinic.id, convLang), namedSlotContext].filter(Boolean).join("\n");
        const multiDaySlots = listMultiDayAvailableSlots(
          todayInZone(currentClinic.tz),
          4,
          currentClinic,
          conversation?.context.doctorName ?? null,
        );
        let rawReply = await askLLM(msgs, currentClinic, multiDaySlots as any, ragContext, convLang);
        // A service the clinic never priced (Ahmed's finding, 2026-12-09): the bot is the clinic's
        // own number, so "call the clinic" is circular. Answer honestly and put the question in the
        // staff queue, without turning on takeover (the patient can still book afterwards).
        const unpricedService = unpricedServiceAsked(lastUserMsg, currentClinic.price_list as any);
        if (unpricedService) {
          rawReply = {
            ...rawReply,
            intent: "query",
            action: "reply",
            slot: null,
            reply: unpricedReply(unpricedService, convLang),
          };
          try {
            createNotification({
              clinic_id: currentClinic.id,
              kind: "price_question",
              phone: msg.phone,
              patient_name: (conversation?.context as any)?.name ?? null,
              message: lastUserMsg,
              bot_reply: rawReply.reply,
              detail: { service: unpricedService },
              at: new Date().toISOString(),
            });
          } catch (err) {
            logger.warn({ err }, "price question: could not queue the handoff");
          }
        }
        // What this clinic costs, from the provider's own token counts (2026-12-09). Recorded after
        // the call, never used to decide anything about the patient's turn.
        // The model still reaches for the clinic's own number when the price is missing (seen live in
        // Arabic price-list questions and in English service names it cannot match to the Arabic
        // price list). A price question must never end with "call the clinic".
        // A price conversation carries over: «بس أنا سمعت إنه مجاني» after a price question is still
        // the same conversation, and the model answers it with the clinic's own number. Look one
        // turn back as well as at this turn.
        const userTurns = msgs.filter((m) => m.role === "user");
        const previousUserMsg = userTurns.length >= 2 ? userTurns[userTurns.length - 2].content : "";
        const priceContext = priceQuestionAsked(lastUserMsg) || priceQuestionAsked(previousUserMsg);
        const haggleContext = haggleAsked(lastUserMsg) || haggleAsked(previousUserMsg);
        const moneyContext = priceContext || haggleContext;
        // Any reply whose only route is "contact the clinic" is a dead end: this chat IS the clinic's
        // line. Price and haggling get their own words; everything else gets the generic handoff.
        if (!unpricedService && refersToClinicPhone(rawReply.reply, currentClinic.phone)) {
          rawReply = {
            ...rawReply,
            intent: "query",
            action: "reply",
            slot: null,
            reply: moneyContext
              ? haggleContext
                ? haggleReply(convLang)
                : unpricedReplyGeneric(convLang)
              : deadEndReply(convLang),
          };
          try {
            createNotification({
              clinic_id: currentClinic.id,
              kind: moneyContext ? "price_question" : "complaint",
              phone: msg.phone,
              patient_name: (conversation?.context as any)?.name ?? null,
              message: lastUserMsg,
              bot_reply: rawReply.reply,
              detail: { service: null },
              at: new Date().toISOString(),
            });
          } catch (err) {
            logger.warn({ err }, "price question: could not queue the handoff");
          }
        }
        const llmUsage = takeLastLlmUsage();
        if (llmUsage) {
          recordTurn(currentClinic.id, {
            promptTokens: llmUsage.promptTokens,
            completionTokens: llmUsage.completionTokens,
          });
        }
        // Never let a provider move an explicit day before the model action reaches Conversation.
        // A contextual day is useful when the confirming turn supplies only a time.
        if (rawReply.slot && ["book-something", "reschedule-booking"].includes(rawReply.action)) {
          const target = parseTargetDate(lastUserMsg, currentClinic.tz)
            ?? parseTargetDate(previousUserMsg, currentClinic.tz);
          const statedWeekday = namedWeekday(lastUserMsg);
          const targetWeekday = target ? new Date(`${target.date}T00:00:00Z`).getUTCDay() : null;
          if (target && (rawReply.slot.start_at.slice(0, 10) !== target.date ||
              (statedWeekday !== null && targetWeekday !== statedWeekday))) {
            const offered = listAvailableSlots(target.date, currentClinic, conversation?.context.doctorName ?? null)
              .slice(0, 3);
            const label = dateLabel(`${target.date}T00:00:00`, convLang);
            const times = offered.map(({start_at}) => formatTime12h(start_at, convLang)).join(convLang === "en" ? ", " : "، ");
            return { ...rawReply, intent: "query", action: "reply", slot: null,
              reply: convLang === "en"
                ? (times ? `I haven't booked anything. For ${label}, I can offer ${times}. Which time works for you?` : `I haven't booked anything. What other date works for you?`)
                : (times ? `محجزتش أي موعد. يوم ${label} فيه ${times}. أنهي ميعاد يناسبك؟` : "محجزتش أي موعد. أنهي يوم تاني يناسبك؟") };
          }
        }
        // A patient who already has a booking and asks to move it must move that booking, not
        // create a second one: coerce a "new booking" action that carries a reschedule intent.
        if (active && rawReply.intent === "reschedule" && rawReply.action === "book-something" && rawReply.slot) {
          rawReply = { ...rawReply, action: "reschedule-booking" };
        }
        // Never move a booking before the patient confirms the new time.
        if (active && rawReply.action === "reschedule-booking" && rawReply.slot) {
          const lastUser = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
          const lastBot = [...msgs].slice(0, -1).reverse().find((m) => m.role === "assistant")?.content ?? "";
          const confirmed = asksRescheduleConfirmation(lastBot) && isAffirmative(lastUser);
          if (!confirmed) {
            const slot = rawReply.slot;
            (conversation!.context as any).pendingReschedule = { ...slot, appointmentId: active.id, originalStart: active.start_at };
            const from = `${dateLabel(active.start_at, convLang)} الساعة ${formatTime12h(active.start_at, convLang)}`;
            const to = `${dateLabel(slot.start_at, convLang)} الساعة ${formatTime12h(slot.start_at, convLang)}`;
            rawReply = {
              ...rawReply,
              action: "reply",
              slot: null,
              reply:
                convLang === "en"
                  ? `Just to confirm: move your appointment from ${from} to ${to}? Reply "yes" and I will move it.`
                  : `أحوّل موعدك من ${from} لـ ${to}؟ قول "أيوه" وأنا أظبطه.`,
            };
          }
        }
        const llmReply = stripInventedReason(enforceCancelFlow(rawReply, msgs, convLang));
        // The provider failed and this is a holding line, not an answer: staff must see it.
        if (isTransientEscalate(llmReply.reason)) meta.silentReason = "skipped";
        if (!needsDoctorChoice(llmReply, msgs, currentClinic)) return llmReply;
        // The patient never picked a doctor. Ask the model once more, in the patient's own
        // language, to ask instead of choosing; fall back to a fixed question if it still books.
        const hint =
          convLang === "en"
            ? "\nIMPORTANT: this clinic has several doctors and the patient has not chosen one. Do NOT book. Ask which doctor or specialty they prefer (list them), and mention they can say 'any doctor'. Use action \"reply\" and no slot."
            : "\nمهم: العيادة فيها أكتر من دكتور والمريض ماختارش. ممنوع تحجز. اسأله يفضل أنهي دكتور أو تخصص (اذكرهم)، وقوله ممكن يقول 'أي دكتور'. استخدم action \"reply\" من غير slot.";
        const again = await askLLM(msgs, currentClinic, multiDaySlots as any, ragContext + hint, convLang);
        return needsDoctorChoice(again, msgs, currentClinic) ? doctorChoiceQuestion(again, currentClinic, convLang) : again;
      },
      validateSlot: (slot) => {
        const currentClinic = getClinicById(activeClinic.id) || activeClinic;
        // A time the patient already holds is not a slot to write (2026-12-11 round 26). Refusing
        // it here is what ends the turn with the honest copy — "that is your own appointment; keep
        // it, move it, or cancel it" — instead of a booking confirmation for something already on
        // the calendar.
        {
          const held = getActiveAppointmentByPhone(msg.phone, currentClinic.id);
          if (held && held.start_at === slot.start_at) {
            if (conversation) (conversation.context as any).lastRefusalReason = "own";
            return false;
          }
        }
        const latest = [...(conversation?.msgs ?? [])].reverse().find(m => m.role === "user")?.content ?? userText;
        const explicitTarget = parseTargetDate(latest, currentClinic.tz);
        const explicitWeekday = namedWeekday(latest);
        if (explicitTarget && (slot.start_at.slice(0, 10) !== explicitTarget.date ||
            (explicitWeekday !== null && new Date(`${explicitTarget.date}T00:00:00Z`).getUTCDay() !== explicitWeekday))) {
          if (conversation) (conversation.context as any).lastRefusalReason = "wrong-day";
          return false;
        }
        if (!revalidateSlot(slot, currentClinic, conversation?.context.doctorName ?? null)) {
          // Refused for availability (taken, past, off-grid), not because the model invented it.
          // The patient hears a different, honest sentence for each.
          if (conversation) (conversation.context as any).lastRefusalReason = "unavailable";
          return false;
        }
        // The invented-slot rule (slotOffer.ts): a time the patient states is a normal booking; a
        // time the model proposes that the patient never said and the engine never offered is
        // refused, and slotRefusal below re-offers from the recorded list in the same turn.
        if (
          judgeProposedSlot({
            startAt: slot.start_at,
            offered: conversation?.context.offeredSlots ?? null,
            // The engine is holding this very slot while it asks its own question, so it is a time
            // the patient has already seen (2026-12-11 round 27). Cleared the moment the hold ends.
            heldByEngine: (() => {
              const c = conversation?.context as
                | { awaitingServiceForSlot?: boolean; awaitingNameForSlot?: boolean; proposedSlot?: { start_at?: string } }
                | undefined;
              if (c && (c.awaitingServiceForSlot || c.awaitingNameForSlot)) return c.proposedSlot?.start_at ?? null;
              // 2026-12-11 round 31: the engine can affirm a time in a plain reply («الموعد ده متاح،
              // من فضلك ما اسمك...») without ever going through askForName, so no hold and no
              // offeredSlots entry exist, and the next turn called the patient's own time invented.
              // A time the engine itself told this patient was available counts as offered for the
              // rest of that booking attempt. Matched on the clock time, because the affirmation
              // carried no day and the engine resolved the day itself.
              const msgs = conversation?.msgs ?? [];
              // The current turn's own reply is already in the transcript by the time this guard
              // runs, so "the last assistant line" is this turn's draft, not the affirmation the
              // patient saw. Look at the assistant line before the patient's current message.
              const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
              let lastAssistantIdx = -1;
              for (let i = (lastUserIdx >= 0 ? lastUserIdx : msgs.length) - 1; i >= 0; i--) {
                if (msgs[i].role === "assistant") { lastAssistantIdx = i; break; }
              }
              if (lastAssistantIdx < 0) return null;
              const lastAssistant = msgs[lastAssistantIdx]?.content ?? "";
              if (!(/متاح|available/i.test(lastAssistant) && /اسم|name/i.test(lastAssistant))) return null;
              let priorUser = "";
              for (let i = lastAssistantIdx - 1; i >= 0; i--) {
                if (msgs[i].role === "user") { priorUser = msgs[i].content; break; }
              }
              if (!namesClockTime(priorUser)) return null;
              const digits = priorUser.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
              const stated = digits.match(/(\d{1,2})(?::(\d{2}))?\s*(الصبح|صباح\S*|العصر|الظهر|الضهر|بالليل|بالعشية|المغرب|مساء\S*|am|pm)?/i);
              if (!stated) return null;
              let hour = Number(stated[1]);
              const minute = Number(stated[2] ?? "0");
              const period = (stated[3] ?? "").toLowerCase();
              if (/مساء|العصر|الضهر|الظهر|بالليل|بالعشية|المغرب|pm/.test(period) && hour < 12) hour += 12;
              if (/الصبح|صباح|am/.test(period) && hour === 12) hour = 0;
              if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) return null;
              const affirmedClock = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
              return String(slot.start_at).slice(11, 16) === affirmedClock ? slot.start_at : null;
            })(),
            // The closure was created on the turn the Conversation was built, so `userText` here is
            // that turn's message, not the patient's latest. Read the latest from the conversation
            // itself, or a patient who states their own time is read as inventing it (2026-12-10).
            patientStatedTime: namesClockTime(
              [...(conversation?.msgs ?? [])].reverse().find((m) => m.role === "user")?.content ?? userText ?? "",
            ),
          }) === "invented"
        ) {
          if (conversation) (conversation.context as any).lastRefusalReason = "invented";
          return false;
        }
        // The bot may follow the patient anywhere, and may never invent a slot on its own
        // (2026-12-10). A time the patient states themselves is a normal booking. A time the model
        // proposes that the patient never said and the engine never offered is refused here, so it
        // can never become an appointment nobody was shown.
        return true;
      },
      // A refused proposal must never end the turn with nothing: the patient would be holding a
      // time the bot itself suggested and no way forward. Refuse and re-offer from the recorded
      // list in the same turn (2026-12-10).
      slotRefusal: (slot: any) => {
        const mine = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
        if (mine && mine.start_at === slot?.start_at) {
          const label = apptLabel(mine);
          const reply = detectedLang === "en"
            ? `That time is already booked for you: ${label}. Would you like to keep it, move it, or cancel it?`
            : `ده معادك المحجوز بالفعل: ${label}. تحب تسيبه زي ما هو، تغيره، ولا تلغيه؟`;
          return { intent: "booking", action: "reply", slot: null, reply, patient_name: null } as any;
        }
        // Re-offer from the calendar as it is now, never from the list cached when the slot was
        // first offered (2026-12-11). That cache is how a refusal came to name the very time it was
        // refusing: the operator books it, the owner closes the day, or slot_minutes changes, and
        // the cached list still holds it. A refusal must never contain the time it just refused.
        const offered = conversation?.context.offeredSlots;
        const reason = (conversation?.context as any)?.lastRefusalReason;
        const latest = [...(conversation?.msgs ?? [])].reverse().find(m => m.role === "user")?.content ?? userText;
        // Re-offer from the day the patient asked for, whatever the refusal reason (2026-12-13).
        // This used to be computed only for "wrong-day", so any other refusal after a patient named
        // tomorrow fell back to the day of the first offer — today — and answered «يوم الأحد 13
        // ديسمبر» to someone who had just said «بكرة».
        const requestedDay = parseTargetDate(latest, activeClinic.tz)?.date ?? null;
        if (!requestedDay && asksAboutADay(latest)) {
          return {
            intent: "booking",
            action: "reply",
            slot: null,
            reply: detectedLang === "en" ? ASK_WHICH_DAY.en : ASK_WHICH_DAY.ar,
            patient_name: null,
          } as any;
        }
        const day = requestedDay ?? offered?.day ?? String(slot?.start_at ?? "").slice(0, 10);
        const asked = formatTime12h(String(slot?.start_at ?? ""), detectedLang);
        const clinicNow = getClinicById(activeClinic.id) ?? activeClinic;
        const candidates = listAvailableSlots(day, clinicNow, conversation?.context.doctorName ?? null)
          .filter((s2) => s2.start_at !== String(slot?.start_at ?? "") && formatTime12h(s2.start_at, detectedLang) !== asked)
          .slice(0, 3);
        const times = candidates.map((s2) => formatTime12h(s2.start_at, detectedLang));
        // Record exactly what is about to be printed (2026-12-11). Without this the patient's next
        // "yes, that one" was refused as an invented time, because the invented-slot rule compared
        // it against a list that still held the old offer — and the loop could not end.
        if (conversation && candidates.length > 0) {
          conversation.context.offeredSlots = { day, times: candidates.map((s2) => s2.start_at.slice(11, 16)) };
          conversation.context.proposedSlot = undefined;
        }
        const dayLabel = dateLabel(`${day}T00:00:00`, detectedLang);
        const why =
          reason === "wrong-day"
            ? (detectedLang === "en" ? "I need to stick to the day you asked for" : "عشان نلتزم باليوم اللي طلبته")
          : reason === "invented"
            ? detectedLang === "en"
              ? "that wasn't one of the times I offered"
              : "الوقت ده مش من اللي عرضته عليك"
            : (() => {
                // The same honesty rule as the bare-yes path (2026-12-11): a slot that left the
                // schedule is not a slot another patient took. Only a slot this engine printed is
                // explained — a time the model invented was never offered, so it gets the neutral
                // sentence instead of a cause that would be false.
                const offeredHere =
                  (offered?.day === String(slot?.start_at ?? "").slice(0, 10) &&
                    (offered?.times ?? []).includes(String(slot?.start_at ?? "").slice(11, 16))) ||
                  conversation?.context.proposedSlot?.start_at === slot?.start_at;
                if (!offeredHere) {
                  return detectedLang === "en" ? "that time isn't available" : "الوقت ده مش متاح";
                }
                const gone = slotGoneReason(
                  { start_at: String(slot?.start_at ?? ""), end_at: String(slot?.end_at ?? "") } as any,
                  clinicNow,
                  conversation?.context.doctorName ?? null,
                );
                if (gone === "taken") return detectedLang === "en" ? "it was taken a moment ago" : "اتحجز قبل رسالتك بلحظة";
                if (gone === "changed") {
                  return detectedLang === "en"
                    ? "the clinic's times changed since I offered it"
                    : "المواعيد اتغيرت من وقت ما عرضته عليك";
                }
                if (gone === "past") return detectedLang === "en" ? "it has already passed" : "عدّى خلاص";
                if (gone === "notice") {
                  return detectedLang === "en"
                    ? "it is inside the notice the clinic needs before an appointment"
                    : "أقرب من المدة اللي العيادة بتحتاج إشعار قبلها";
                }
                if (gone === "horizon") {
                  return detectedLang === "en"
                    ? "it is further ahead than the clinic takes bookings"
                    : "أبعد من أقصى مدة العيادة بتحجز لها";
                }
                if (gone === "closed") {
                  return detectedLang === "en" ? "the clinic is closed that day" : "العيادة مقفولة اليوم ده";
                }
                return detectedLang === "en" ? "that time isn't available" : "الوقت ده مش متاح";
              })();
        const reply = times.length
          ? detectedLang === "en"
            ? `Sorry, I can't book ${asked} - ${why}. On ${dayLabel} I can do ${times.join(" or ")}. Which suits you?`
            : `معلش، مش هقدر أحجز ${asked}، ${why}. يوم ${dayLabel} عندي ${times.join(" أو ")}. تحب أنهي واحد؟`
          : detectedLang === "en"
            ? `Sorry, ${asked} isn't available. Which day and time suit you?`
            : `معلش، ${asked} مش متاح. تحب أنهي يوم ووقت يناسبك؟`;
        return { intent: "booking", action: "reply", slot: null, reply, patient_name: null } as any;
      },
      patientNamedTime: (m: string) => namesClockTime(m),
      // What counts as the patient accepting a time, as opposed to the model offering one
      // (2026-12-11 round 26).
      patientAccepted: (m: string) =>
        isBareYes(m) || isJustATime(m) || namesClockTime(m) || isAffirmative(m) || isRescheduleIntent(m),
      // A write that lost its slot to the patient's own existing appointment must say so
      // instead of blaming another patient (2026-12-10).
      existingAtSlot: (slot) => {
        const currentClinic = getClinicById(activeClinic.id) ?? activeClinic;
        const mine = getActiveAppointmentByPhone(msg.phone, currentClinic.id);
        if (!mine || mine.start_at !== slot.start_at) return null;
        return apptLabel(mine);
      },
      commit: (ctx) => {
        const currentClinic = getClinicById(activeClinic.id) ?? activeClinic;
        return commitBooking(msg.phone, ctx, currentClinic);
      },
      cancel: () => {
        const currentClinic = getClinicById(activeClinic.id) ?? activeClinic;
        return cancelBooking(msg.phone, currentClinic);
      },
      reschedule: (ctx, newSlot) => {
        const currentClinic = getClinicById(activeClinic.id) ?? activeClinic;
        // Record the move on the context the conversation actually holds, so the reply describes
        // the move that happened — with both days when the day changed (2026-12-11 round 29). The
        // model's own «تمام» names nothing the patient can check, and the next turn used to answer
        // "you already have an appointment" while the row had just moved.
        const before = getActiveAppointmentByPhone(msg.phone, currentClinic.id);
        const done = rescheduleBooking(msg.phone, newSlot, currentClinic);
        if (before) {
          ctx.movedFrom = before.start_at;
          ctx.movedTo = newSlot.start_at;
        }
        return done;
      },
    });

    if (humanTakeover) {
      conversation.setHumanTakeover(true);
    }
    // Resume a conversation that outlived the process (2026-12-11). Nothing read the persisted
    // state and context back, so a restart greeted the patient again and dropped the flow state,
    // the name, the chosen doctor, the pending slot and the offered times. A conversation older
    // than the idle window is not resumed: the flow would be stale, and the greeting is right.
    {
      const savedContext = (persistedState?.context ?? {}) as Record<string, unknown>;
      const lastAt = Date.parse(String(persistedState?.last_interaction_at ?? ""));
      const fresh = Number.isFinite(lastAt) && Date.now() - lastAt < STALE_SESSION_MS;
      // `done` and `escalate` are finished conversations: resuming them made a restart inside
      // half an hour look like a patient mid-booking when the booking was already written
      // (2026-12-11).
      const resumable =
        persistedState?.state && !["welcome", "done", "escalate"].includes(String(persistedState.state));
      if (persistedState && fresh && resumable) {
        conversation.restore(persistedState.state, savedContext, savedContext.history as any);
        logger.info(
          { phone: maskPhone(msg.phone), clinic_id: activeClinic.id, state: persistedState.state },
          "resumed the stored conversation after a restart",
        );
      }
    }
    setSession(activeClinic.id, msg.phone, conversation);
  }

  // Ensure current language is reflected in context
  conversation.context.language = detectedLang;
  // A time the engine itself offered, said back by the patient, is booked (2026-12-11 round 25).
  // After the length copy offered «11:00 أو 11:30 أو 12:00» for the new doctor, «خليها 11:00 مع د.
  // سامي» was answered "مش هقدر أحجز 11:00، المواعيد اتغيرت" and then offered 9:00 — two different
  // answers to "what is free" from one engine.
  {
    const asked = /\b(\d{1,2})[:.](\d{2})\b/.exec(userText);
    const heldOrOffered =
      (conversation.context.proposedSlot as { start_at?: string } | undefined)?.start_at ??
      (conversation.context.offeredSlots?.day ? `${conversation.context.offeredSlots.day}T00:00:00` : null);
    const askedDay = parseTargetDate(userText, tz)?.date ?? heldOrOffered?.slice(0, 10) ?? null;
    if (asked && askedDay && conversation.context.name && !(conversation.context as any).awaitingServiceForSlot) {
      const hhmm = `${String(Number(asked[1])).padStart(2, "0")}:${asked[2]}`;
      const offeredTimes = conversation.context.offeredSlots?.times ?? [];
      const wasOffered = offeredTimes.includes(hhmm) || askedDay === heldOrOffered?.slice(0, 10);
      const match = wasOffered
        ? listAvailableSlots(askedDay, activeClinic, conversation.context.doctorName ?? null).find(
            (sl) => sl.start_at.slice(11, 16) === hhmm,
          )
        : undefined;
      if (match) {
        conversation.context.proposedSlot = { start_at: match.start_at, end_at: match.end_at };
        try {
          await commitBooking(msg.phone, conversation.context, activeClinic);
          conversation.setState("done");
          conversation.context.proposedSlot = undefined;
          conversation.context.offeredSlots = undefined;
          const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
          persistConversation(msg.phone, activeClinic.id, conversation);
          adoptRecentMove(conversation.context, msg.phone, appt, () =>
            persistConversation(msg.phone, activeClinic.id, conversation),
          );
          const header = bookingDoneHeader(conversation.context, detectedLang);
          return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
        } catch (err) {
          if (err instanceof ServiceRequiredError) {
            (conversation.context as { awaitingServiceForSlot?: boolean }).awaitingServiceForSlot = true;
            const list = err.options
              .map((o) => (detectedLang === "en" ? toEnglishService(o) : o))
              .join(detectedLang === "en" ? " or " : " ولا ");
            persistConversation(msg.phone, activeClinic.id, conversation);
            return detectedLang === "en"
              ? `Which service is the appointment for, ${list}?`
              : `الموعد لأي خدمة، ${list}؟`;
          }
          // Anything else: fall through to the normal turn, which explains the slot honestly.
          conversation.context.proposedSlot = undefined;
        }
      }
    }
  }
  // A single-doctor clinic never asks "which doctor"; a multi-doctor clinic keeps the one the
  // patient picked, matched to the clinic's canonical name so slot filtering and booking agree.
  {
    // While the name is owed, «د. أحمد» is the patient answering the name question, not a request
    // for another doctor (2026-12-11 round 23): switching the doctor moved the grid under the held
    // slot, and the patient got "that time was taken" with the name lost.
    const nameOwedHere =
      !!(conversation.context as { awaitingNameForSlot?: boolean }).awaitingNameForSlot &&
      !conversation.context.name;
    const answerLooksLikeAName =
      nameOwedHere &&
      (isValidPatientName(userText.trim()) || /^\s*(?:د\s*\.?|الدكتوره?|دكتوره?|أ\s*\.|ا\s*\.|م\s*\.)\s+/.test(userText));
    const namedInMessage = answerLooksLikeAName ? null : resolveDoctorName(activeClinic, userText);
    if (namedInMessage) conversation.context.doctorName = namedInMessage;
    // A doctor change while a slot is held goes through the held-slot length check, whatever else
    // the message carries (2026-12-11 round 24): «خليها مع د. سامي» used to reach the model, the
    // write refused on the different end time, and the patient was told the clinic's times had
    // changed when nothing had changed and nobody had taken the slot.
    {
      const heldNow = conversation.context.proposedSlot as
        | { start_at: string; end_at: string }
        | undefined;
      if (heldNow && namedInMessage) {
        const lenReply = heldSlotLengthReply(
          activeClinic,
          heldNow,
          conversation.context.doctorName ?? null,
          detectedLang,
        );
        if (lenReply) {
          const day = heldNow.start_at.slice(0, 10);
          const offeredTimes = listAvailableSlots(day, activeClinic, conversation.context.doctorName ?? null)
            .filter((sl) => sl.start_at >= heldNow.start_at)
            .slice(0, 3)
            .map((sl) => sl.start_at.slice(11, 16));
          conversation.context.proposedSlot = undefined;
          if (offeredTimes.length) conversation.context.offeredSlots = { day, times: offeredTimes };
          conversation.setState("choosing_slot");
          conversation.msgs.push({ role: "assistant", content: lenReply });
          persistConversation(msg.phone, activeClinic.id, conversation);
          logger.info({ phone: maskPhone(msg.phone), doctor: conversation.context.doctorName }, "doctor change moved the held slot's length");
          return lenReply;
        }
      }
    }
    const canonical = canonicalDoctor(activeClinic, conversation.context.doctorName);
    if (canonical) conversation.context.doctorName = canonical;
    else if ((activeClinic.doctors ?? []).length === 1) {
      conversation.context.doctorName = activeClinic.doctors[0].name;
    }
  }

  // A doctor the patient names that the clinic does not have is never swapped for another
  // (2026-12-11): ask which doctor instead of attributing the booking to someone they did not name.
  {
    // The patient is answering the name question with something that is a name, title and all
    // («د. أحمد»), so it is not a request for a doctor this clinic does not have (2026-12-11 round 21).
    const nameOwed = !!(conversation.context as any).awaitingNameForSlot && !conversation.context.name;
    const answerIsName = nameOwed && isValidPatientName(userText.trim());
    // A title in front of something that is not a name («د. بكرة») is still an answer to the name
    // question, not a request for a doctor (2026-12-11 round 22).
    const answerLooksLikeName =
      nameOwed && (answerIsName || /^\s*(?:د\s*\.?|الدكتوره?|دكتوره?|أ\s*\.|ا\s*\.|م\s*\.)\s+/.test(userText));
    // A specialty nobody here covers is answered as a specialty, not as a name we do not have
    // (2026-12-11).
    const missingSpecialty = answerLooksLikeName ? null : missingSpecialtyMention(activeClinic, userText);
    if (missingSpecialty) {
      const list = (activeClinic.doctors ?? [])
        .map((d) =>
          detectedLang === "en" ? englishDoctorName(d) : d.specialty ? `${d.name} (${d.specialty})` : d.name,
        )
        .join(detectedLang === "en" ? ", " : "، ");
      const single = (activeClinic.doctors ?? []).length === 1;
      return detectedLang === "en"
        ? `We don't have a doctor for ${missingSpecialty} at this clinic. The doctor here is ${list}. ${single ? "Shall I book you with them?" : "Which one would you like?"}`
        : `مفيش عندنا دكتور تخصص ${missingSpecialty}. المتاح هنا: ${list}. ${single ? "تحب أحجزلك معاه؟" : "تحب تحجز مع مين؟"}`;
    }
    const unknownDoctor = answerLooksLikeName ? null : unknownDoctorMention(activeClinic, userText);
    if (unknownDoctor) {
      const list = (activeClinic.doctors ?? [])
        .map((d) => (detectedLang === "en" ? englishDoctorName(d) : d.name))
        .join(detectedLang === "en" ? ", " : "، ");
      // Neither a doctor here nor a specialty this clinic lists: say that, instead of calling a
      // specialty a wrong name (2026-12-11).
      return detectedLang === "en"
        ? `We don't have a doctor by that name or specialty at this clinic. Available: ${list}. Which one would you like?`
        : `مفيش عندنا طبيب بالاسم أو التخصص ده. المتاحين: ${list}. تحب تحجز مع مين؟`;
    }
    const onlyDoctorRaw = answerLooksLikeName ? null : onlyDoctorMismatch(activeClinic, userText);
    if (onlyDoctorRaw) {
      // The English reply carries the doctor's English name: "Who is the doctor there? Is she good?"
      // came back with an Arabic name in an English sentence (2026-12-13).
      const onlyDoctor =
        detectedLang === "en"
          ? englishDoctorName({
              name: onlyDoctorRaw,
              specialty: (activeClinic.doctors ?? []).find((d) => d.name === onlyDoctorRaw)?.specialty,
            })
          : onlyDoctorRaw;
      return detectedLang === "en"
        ? `There isn't a doctor by that name here. ${onlyDoctor.charAt(0).toUpperCase() + onlyDoctor.slice(1)} is available. Would you like an appointment with them?`
        : `مفيش عندنا دكتور بالاسم ده. المتاح ${onlyDoctor}. تحب تحجز؟`;
    }
  }

  // A clinic with no doctors cannot take a booking at all (2026-12-11). It used to book the patient
  // under "طبيب العيادة" — a doctor that does not exist — so say there is no availability instead.
  if (
    (activeClinic.doctors ?? []).length === 0 &&
    (looksLikeBookingRequest(userText) ||
      // A patient asking for a doctor or a specialty at a clinic that has none gets the same
      // sentence as a patient asking to book: "عايز دكتور عيون" used to fall through to the model
      // and come back as a greeting (2026-12-11).
      doctorMentionTail(userText) !== null ||
      conversation.state === "confirming" ||
      conversation.state === "choosing_slot" ||
      conversation.state === "collecting_details")
  ) {
    // The clinic has not added its doctors yet: say that, rather than blaming the time or telling
    // the patient to try again later, which never helps (2026-12-11). The patient must never hear
    // about «النظام» or «لوحة التحكم» (2026-12-12, the verifier's finding): it is a staff handoff.
    try {
      createNotification({
        clinic_id: activeClinic.id,
        kind: "skipped",
        phone: msg.phone.replace(/@.*$/, ""),
        patient_name: conversation.context.name ?? null,
        message: "العيادة من غير أطباء مسجلين — المريض طلب يحجز ومقدرناش نحجزه",
        bot_reply: null,
        detail: { reason: "clinic_without_doctors" },
      });
    } catch {}
    return clinicCannotBookYet(detectedLang);
  }

  // ── A day that already passed this year is not rolled into a booking silently ──
  // «5 ديسمبر» on 11 December resolved to 5 December *next year*, and the confirmation read
  // «هحجزلك الأحد 5 ديسمبر» with no year — a date a year away that reads like next week. The patient
  // is asked which they mean; nothing is offered or booked on the rolled day until they answer.
  {
    const ctx = conversation.context as ConversationContext;
    const today = nowNaiveInZone(tz).slice(0, 10);
    const parsed = parseTargetDate(userText, tz);
    const pending = ctx.pendingRolledDate;
    if (pending && (isAffirmative(userText) || parsed?.date === pending.date)) {
      // They mean the coming one. The resolved day goes into this turn's text as an ISO date, which
      // parseTargetDate reads first, so the model, the offer and validateSlot all see one day.
      delete ctx.pendingRolledDate;
      userText = `${userText} (${pending.date})`;
      logger.info(
        { phone: maskPhone(msg.phone), clinic_id: activeClinic.id, day: pending.date },
        "patient confirmed the rolled-over day",
      );
    } else if (parsed?.rolledYear && !parsed.yearWritten) {
      ctx.pendingRolledDate = { date: parsed.date };
      const label = dateLabelWithYear(parsed.date, detectedLang, today);
      const passedDay = dateLabel(`${today.slice(0, 4)}-${parsed.date.slice(5, 10)}`, detectedLang, today);
      const reply =
        detectedLang === "en"
          ? `${passedDay} has already passed this year. Did you mean ${label}? Reply "yes" and I will look for times that day, or tell me the day you want.`
          : `${passedDay} اللي فات مش ممكن أحجز عليه. تقصد ${label}؟ رد بـ "أيوه" وأنا أدورلك على مواعيد اليوم ده، أو قولي اليوم اللي يناسبك.`;
      // The question goes into the transcript so the next turn knows what the "أيوه" answers.
      conversation.msgs.push({ role: "assistant", content: reply });
      persistConversation(msg.phone, activeClinic.id, conversation);
      return reply;
    } else if (pending) {
      // A different day, or a "no": the rolled day is dropped and this turn is read as it stands.
      delete ctx.pendingRolledDate;
    }
  }

  // ── Cancel / reschedule are code flows, not model judgement ────────────────
  // A small model answered "yes, cancel it" with a booking attempt in live testing.
  // The confirmation and the write are handled here, deterministically.
  const activeAppointment = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
  const flowLang: "ar" | "en" = detectedLang;
  const apptLabel = (a: typeof activeAppointment) => {
    if (!a) return "";
    const d = dateLabel(a.start_at, flowLang, nowNaiveInZone(activeClinic.tz || "Africa/Cairo"));
    const t = formatTime12h(a.start_at, flowLang);
    const doc = a.doctor_name ? (flowLang === "en" ? ` with ${a.doctor_name}` : ` مع ${a.doctor_name}`) : "";
    return flowLang === "en" ? `${d} at ${t}${doc}` : `${d} الساعة ${t}${doc}`;
  };

  // Naming the time you already hold is neither a new booking nor a move (2026-12-11 round 26).
  // Answered here, before anything can write, so the patient hears the truth about their own
  // appointment instead of a confirmation for a second one or a bare «تمام.».
  {
    const clock = appointmentTime(userText);
    if (activeAppointment && clock) {
      const h24 =
        clock.period === "am"
          ? clock.hour % 12
          : clock.period === "pm"
            ? (clock.hour % 12) + 12
            : clock.hour;
      const hhmm = `${String(h24).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}`;
      const heldHhmm = String(activeAppointment.start_at).slice(11, 16);
      if (hhmm === heldHhmm) {
        // If this conversation just moved the appointment here, say that instead of "already
        // yours" (2026-12-11 round 28): the patient asked for this time, the engine moved the
        // appointment, and the next turn must confirm the move they made — with both days when the
        // day changed — not tell them the time was theirs all along.
        const moved = conversation.context as { movedFrom?: string; movedTo?: string };
        if (moved.movedFrom && moved.movedTo && moved.movedTo === activeAppointment.start_at) {
          return ensureConfirmationDetails(
            bookingDoneHeader(conversation.context, detectedLang),
            activeAppointment,
            activeClinic,
            detectedLang,
          );
        }
        const label = apptLabel(activeAppointment);
        return flowLang === "en"
          ? `That is your appointment already: ${label}. Would you like to keep it, move it, or cancel it?`
          : `ده معادك المحجوز بالفعل: ${label}. تحب تسيبه زي ما هو، تغيره، ولا تلغيه؟`;
      }
    }
  }

  const ctxAny = conversation.context as any;
  if (ctxAny.pendingCancel) {
    if (isAffirmative(userText)) {
      if (!activeAppointment || activeAppointment.id !== ctxAny.pendingCancel) {
        ctxAny.pendingCancel = false;
        return flowLang === "en"
          ? "The appointment changed, so I did not cancel anything. Please ask me again if you want to cancel."
          : "الموعد اتغير، فملغيتش أي حجز. لو عايز تلغي، اطلب مني تاني.";
      }
      await cancelBooking(msg.phone, activeClinic);
      deleteSession(activeClinic.id, msg.phone);
      upsertConversationState(msg.phone, { state: "welcome", context: {} }, activeClinic.id);
      return flowLang === "en"
        ? `Your appointment (${apptLabel(activeAppointment)}) has been cancelled. Would you like to book a new time?`
        : `تم إلغاء موعدك يوم ${apptLabel(activeAppointment)}. لو حبيت تحجز تاني قولّي.`;
    }
    if (isNegative(userText)) ctxAny.pendingCancel = false;
  }
  if (ctxAny.pendingReschedule) {
    if (isAffirmative(userText)) {
      const target = ctxAny.pendingReschedule as { start_at: string; end_at: string; appointmentId: string; originalStart: string };
      if (activeAppointment?.id === target.appointmentId && activeAppointment.start_at === target.originalStart &&
          revalidateSlot(target, activeClinic, activeAppointment.doctor_name)) {
        await rescheduleBooking(msg.phone, target, activeClinic);
        // The confirmation for a move names both sides of it (2026-12-11 round 29). "تم تحويل
        // موعدك إلى 12:00" alone leaves the patient to work out which appointment moved, and the
        // turn that follows it used to answer as if the new time was something they already held.
        const movedHeader =
          flowLang === "en"
            ? `Your appointment has been moved from ${dateLabel(target.originalStart, "en")} at ${formatTime12h(target.originalStart, "en")} to ${dateLabel(target.start_at, "en")} at ${formatTime12h(target.start_at, "en")}.`
            : `تم تحويل موعدك من ${dateLabel(target.originalStart)} الساعة ${formatTime12h(target.originalStart)} لـ ${dateLabel(target.start_at)} الساعة ${formatTime12h(target.start_at)}.`;
        const movedAppt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
        deleteSession(activeClinic.id, msg.phone);
        upsertConversationState(msg.phone, { state: "welcome", context: {} }, activeClinic.id);
        return movedAppt ? ensureConfirmationDetails(movedHeader, movedAppt, activeClinic, flowLang) : movedHeader;
      }
      ctxAny.pendingReschedule = null;
      return flowLang === "en" ? "I couldn't move that appointment. No change was made. What other time works?" : "مقدرتش أغير الموعد ده، ومفيش حاجة اتغيرت. أنهي وقت تاني يناسبك؟";
    } else if (isNegative(userText)) {
      ctxAny.pendingReschedule = null;
      if (!priceQuestionAsked(userText)) return flowLang === "en" ? "Okay, your appointment is unchanged." : "تمام، موعدك زي ما هو.";
    } else if (isCancelIntent(userText) || priceQuestionAsked(userText)) {
      ctxAny.pendingReschedule = null;
    }
  }
  if (!ctxAny.pendingCancel && !ctxAny.pendingReschedule && isCancelIntent(userText)) {
    if (!activeAppointment) {
      return flowLang === "en" ? "I couldn't find an active appointment to cancel." : "مفيش موعد قائم على الرقم ده أقدر ألغيه.";
    }
    ctxAny.pendingCancel = activeAppointment.id;
    return flowLang === "en"
      ? `Just to be sure: do you want me to cancel your appointment (${apptLabel(activeAppointment)})? Reply "yes" and I will cancel it.`
      : `ألغي موعدك يوم ${apptLabel(activeAppointment)}؟ قول "أيوه" وأنا ألغيه.`;
  }

  const changeNoun = /موعد|ميعاد|معاد|حجز|appointment|booking/i;
  const changeIntent = isRescheduleIntent(userText) &&
    (changeNoun.test(userText) || !!parseTargetDate(userText, activeClinic.tz) || !!appointmentTime(userText));
  const nowMs = Date.now();
  let draft = ctxAny.rescheduleDraft as { appointmentId: string; day: string | null; until: number; turnsLeft: number } | null;
  if (draft && (draft.appointmentId !== activeAppointment?.id || !(draft.until > nowMs) || !(draft.turnsLeft > 0))) {
    draft = ctxAny.rescheduleDraft = null;
  }
  // In "move it from tomorrow to Saturday", parse the destination only.
  const destination = userText.split(/\s+(?:إلى|الى|to)\s+|\s+ل(?=بعد\s*بكر[هة]|بكر[هة]|يوم\s|20\d{2}-)/i).at(-1) ?? userText;
  const asked = parseTargetDate(destination, activeClinic.tz);
  const clock = appointmentTime(destination);
  // "لأ خليها بكرة" opens with a negation but names a new day: it is a destination, not a
  // withdrawal, so the escape only applies to a refusal that carries no date and no clock.
  if ((draft || ctxAny.pendingReschedule) && !isCancelIntent(userText) && !asked && !clock &&
      (isNegative(userText) || /(?:خلاص سيبك|مش عايز أغي[ّ]?ر|never mind|forget it)/iu.test(userText))) {
    ctxAny.rescheduleDraft = null;
    ctxAny.pendingReschedule = null;
    draft = null;
    if (!priceQuestionAsked(userText) && !/(?:عايز|عاوز|عايزة)\s+(?:أعرف|اعرف|أسأل|اسأل)|\b(?:price|address|how much)\b/i.test(userText)) {
      return flowLang === "en" ? "Okay, your appointment is unchanged." : "تمام، موعدك زي ما هو.";
    }
  }
  if (isCancelIntent(userText) || priceQuestionAsked(userText)) {
    ctxAny.rescheduleDraft = null;
    draft = null;
  }
  if (draft && !changeIntent && !asked && !clock) ctxAny.rescheduleDraft = draft = null;
  if (!ctxAny.pendingCancel && !ctxAny.pendingReschedule && (changeIntent || draft)) {
    if (!activeAppointment) {
      ctxAny.rescheduleDraft = null;
      return flowLang === "en" ? "I couldn't find an active appointment to move." : "مفيش موعد قائم على الرقم ده أقدر أغيره.";
    }
    const pickedDay = asked?.date ?? draft?.day ?? null;
    const weekday = namedWeekday(destination);
    const storeDraft = (day: string | null) => {
      ctxAny.rescheduleDraft = { appointmentId: activeAppointment.id, day, until: draft?.until ?? nowMs + 120_000, turnsLeft: draft ? draft.turnsLeft - 1 : 2 };
      ctxAny.pendingReschedule = null;
    };
    if (!pickedDay || (asked && weekday !== null && new Date(`${asked.date}T00:00:00Z`).getUTCDay() !== weekday)) {
      storeDraft(null);
      return flowLang === "en" ? "What date would you like to move your appointment to?" : "تحب تنقل موعدك لأنهي يوم؟";
    }
    const slots = listAvailableSlots(pickedDay, activeClinic, activeAppointment.doctor_name);
    const sameClock = ({start_at}: {start_at:string}) => {
      if (!clock) return false;
      const h = Number(start_at.slice(11,13));
      const m = Number(start_at.slice(14,16));
      if (m !== clock.minute) return false;
      if (clock.period === "am") return h === clock.hour % 12;
      if (clock.period === "pm") return h === clock.hour % 12 + 12;
      return h === clock.hour || (clock.hour >= 1 && clock.hour < 12 && h === clock.hour + 12);
    };
    const matching = slots.filter(sameClock);
    if (matching.length === 1) {
      const target = matching[0];
      ctxAny.rescheduleDraft = null;
      ctxAny.pendingReschedule = { ...target, appointmentId: activeAppointment.id, originalStart: activeAppointment.start_at };
      return flowLang === "en"
        ? `Move your appointment from ${apptLabel(activeAppointment)} to ${dateLabel(target.start_at, "en")} at ${formatTime12h(target.start_at, "en")}? Reply "yes" to confirm.`
        : `أحوّل موعدك من ${apptLabel(activeAppointment)} لـ ${dateLabel(target.start_at)} الساعة ${formatTime12h(target.start_at)}؟ قول "أيوه" وأنا أظبطه.`;
    }
    const suggestions = (matching.length ? matching : slots)
      .filter(s => clock || !/الصبح|صباح|morning/i.test(destination) || Number(s.start_at.slice(11,13)) < 12)
      .slice(0,3);
    storeDraft(suggestions.length ? pickedDay : null);
    if (!suggestions.length) {
      return flowLang === "en" ? "No matching opening. Your original appointment is unchanged. What other day works for you?" : "مفيش ميعاد مناسب. موعدك الحالي زي ما هو. أنهي يوم تاني يناسبك؟";
    }
    const times = suggestions.map(s=>formatTime12h(s.start_at,flowLang)).join(flowLang === "en" ? ", " : "، ");
    const label = dateLabel(`${pickedDay}T00:00:00`,flowLang);
    return flowLang === "en"
      ? `Your original appointment is unchanged. On ${label} the choices are ${times}. Which time would you like?`
      : `موعدك الحالي زي ما هو. يوم ${label} المتاح ${times}. أنهي ميعاد تحب تختار؟`;
  }

  // A treatment the clinic does not list is named as such, never swapped for one it does
  // (2026-12-13). «عايز أحجز تنظيف اسنان» at a checkup-only clinic used to offer slots at once and
  // store a checkup at the checkup price, so the patient arrived expecting a cleaning and was
  // charged for something else without ever being told.
  {
    const offeredNames = clinicServiceNames(activeClinic);
    if (offeredNames.length > 0 && !resolveService(activeClinic, userText)) {
      const asked = normalizeArabicLetters(userText).match(UNOFFERED_TREATMENT_WORDS);
      if (asked) {
        const list = offeredNames
          .map((n) => (detectedLang === "en" ? toEnglishService(n) : n))
          .join(detectedLang === "en" ? ", " : "، ");
        // A price question that also names an unoffered treatment still gets its price (2026-12-13):
        // «بكام الكشف والتنظيف؟» used to answer only the refusal, so the patient was told nothing
        // about the price that is right there in the clinic's list.
        const priceLine = (() => {
          if (!priceQuestionAsked(normalizePriceText(userText))) return "";
          const said = normalizeArabicLetters(userText);
          const rows: string[] = [];
          for (const name of offeredNames) {
            const words = normalizeArabicLetters(name).split(/\s+/).filter((w) => w.length >= 3);
            const englishWords = toEnglishService(name).toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
            const saidLower = userText.toLowerCase();
            // «بكام الكشف والتنظيف؟» names the checkup as «الكشف», and an English patient says
            // "checkup": match on any word of either name (2026-12-13).
            if (!words.length && !englishWords.length) continue;
            const mentioned = words.some((w) => said.includes(w)) || englishWords.some((w) => saidLower.includes(w));
            if (!mentioned) continue;
            const price = priceFacts(activeClinic).find((row) =>
              normalizeArabicLetters(row.label).includes(words[0]) || normalizeArabicLetters(row.label) === normalizeArabicLetters(name),
            );
            if (!price || price.price === null) continue;
            const amount = detectedLang === "en" ? `${price.price} ${price.currency}` : `${price.price} ${currencyAr(price.currency)}`;
            rows.push(detectedLang === "en" ? `The ${toEnglishService(name)} is ${amount}.` : `${name} بـ ${amount}.`);
          }
          return rows.join(" ");
        })();
        const reply =
          detectedLang === "en"
            ? `${priceLine ? `${priceLine} ` : ""}We don't offer ${asked[0]} at this clinic. What we do offer: ${list}. Which one would you like?`
            : `${priceLine ? `${priceLine} ` : ""}مفيش عندنا ${asked[0]} في العيادة. اللي بنقدمه: ${list}. تحب تحجز أيه؟`;
        conversation.msgs.push({ role: "user", content: userText }, { role: "assistant", content: reply });
        persistConversation(msg.phone, targetClinicId, conversation);
        return reply;
      }
    }
  }

  // Resolve short scheduling answers from the calendar before a provider call. A day or
  // period is a preference, not consent to book. Keep the actual offer in the flow state.
  {
    const t = normalizeArabicLetters(userText).replace(/[؟?!.,،]+$/u, "").trim();
    const periodOnly = /^(?:الصبح|الصبحية|الصباح|بدري|بالليل|المساء|بعد الضهر|بعد الظهر|(?:in the )?(?:morning|afternoon|evening)|early)$/i.test(t);
    const dayOnly = !namesClockTime(userText) && (dayPhraseOnly(userText) || /^(?:today|tomorrow|tomorow|بعد بكره|بعد بكرة|غدا|اليوم|day after tomorrow)$/i.test(t));
    const asksForOpenings = requestsBookingOpenings(userText);
    const target = dayOnly || asksForOpenings ? parseTargetDate(userText, tz) : null;
    const requestedDay = target && !target.rolledYear && (target.candidates?.length ?? 0) < 2 &&
      (namedWeekday(userText) === null || new Date(`${target.date}T00:00:00Z`).getUTCDay() === namedWeekday(userText))
      ? target.date : null;
    const offered = conversation.context.offeredSlots;
    const held = conversation.context.proposedSlot;
    const lastPatient = [...conversation.msgs].reverse().find((m) => m.role === "user")?.content ?? "";
    const bookingThread = !!offered?.times.length || !!held || conversation.state === "choosing_slot" ||
      requestsBookingOpenings(lastPatient) || isFreshBookingIntent(lastPatient) || /^(?:موعد|ميعاد|حجز|appointment)$/i.test(lastPatient.trim());
    const doctor = conversation.context.doctorName;
    const unambiguous = !target || !!requestedDay;
    const freeToOffer = !activeAppointment && !ctxAny.pendingCancel && !ctxAny.pendingReschedule &&
      !ctxAny.awaitingServiceForSlot && !ctxAny.awaitingNameForSlot;
    if (freeToOffer && !doctor && asksForOpenings && unambiguous && activeClinic.doctors.length > 1) {
      const doctors = activeClinic.doctors.map(d => d.name).join(detectedLang === "en" ? ", " : "، ");
      const reply = detectedLang === "en" ? `Which doctor would you like to see: ${doctors}?` : `تحب تحجز مع مين: ${doctors}؟`;
      conversation.msgs.push({ role: "user", content: userText }, { role: "assistant", content: reply });
      conversation.setState("choosing_slot");
      persistConversation(msg.phone, targetClinicId, conversation);
      return reply;
    }
    const selectedDoctorNow = !!doctor && !!resolveDoctorName(activeClinic, userText) && requestsBookingOpenings(lastPatient) && !namesClockTime(userText);
    if (freeToOffer && doctor && ((asksForOpenings && unambiguous) || selectedDoctorNow || (bookingThread && (requestedDay || periodOnly)))) {
      const preferenceSource = selectedDoctorNow ? lastPatient : userText;
      const period = periodOnly || asksForOpenings || selectedDoctorNow ? requestedPeriod(preferenceSource) : null;
      const wantedDay = requestedDay ?? (selectedDoctorNow ? parseTargetDate(lastPatient, tz)?.date : null) ??
        ((periodOnly || !asksForOpenings) ? held?.start_at.slice(0, 10) ?? offered?.day ?? parseTargetDate(lastPatient, tz)?.date : null);
      const today = todayInZone(tz);
      let day = wantedDay ?? today;
      const inPeriod = (slot: { start_at: string }) => !period || slotPeriod(slot.start_at) === period;
      let slots = listAvailableSlots(day, activeClinic, doctor).filter(inPeriod);
      if (!wantedDay && !slots.length) {
        const earliest = listMultiDayAvailableSlots(today, 14, activeClinic, doctor).find(d => d.slots.some(inPeriod));
        if (earliest) { day = earliest.date; slots = earliest.slots.filter(inPeriod); }
      }
      const label = dateLabel(day, detectedLang);
      const previouslyOffered = !asksForOpenings && offered?.day === day
        ? slots.filter((slot) => offered.times.includes(slot.start_at.slice(11, 16))) : [];
      const single = !asksForOpenings && held?.start_at.slice(0, 10) === day && slots.find((slot) => slot.start_at === held.start_at) ||
        previouslyOffered[0];
      let reply: string;
      ctxAny.awaitingNameForSlot = false;
      conversation.context.proposedSlot = undefined;
      conversation.context.offeredSlots = undefined;
      conversation.setState("choosing_slot");
      if (single) {
        conversation.context.proposedSlot = { start_at: single.start_at, end_at: single.end_at };
        conversation.setState("confirming");
        const time = formatTime12h(single.start_at, detectedLang);
        if (periodOnly && period) {
          const shift = detectedLang === "en" ? `the ${period}` : {morning: "الصبح", afternoon: "بعد الضهر", evening: "بالليل"}[period];
          const lastReply = [...conversation.msgs].reverse().find(m => m.role === "assistant")?.content;
          const matchingTime = detectedLang === "en"
            ? `Yes, ${time} on ${label} is in ${shift}. Would you like that time or a different one?`
            : `تمام، ${label} الساعة ${time} من مواعيد ${shift}. يناسبك ده ولا أقولك وقت تاني؟`;
          // A period isn't consent. If they repeat it, explain the two ways forward instead of
          // asking the same yes/no again or replacing a still-available time without permission.
          reply = held?.start_at === single.start_at && (lastReply === matchingTime || lastPatient === userText)
            ? (detectedLang === "en" ? `Reply yes for ${time} on ${label}, or tell me a time you prefer.`
              : `لو ${time} ${label} يناسبك قول «أيوه»، أو قولي الساعة اللي تريحك.`)
            : matchingTime;
        } else {
          reply = detectedLang === "en" ? `Shall I book ${label} at ${time} for you?` : `أحجزلك ${label} الساعة ${time}؟`;
        }
      } else if (slots.length > 0) {
        const set = slots.slice(0, 3);
        conversation.context.offeredSlots = { day, times: set.map((slot) => slot.start_at.slice(11, 16)) };
        const times = set.map((slot) => formatTime12h(slot.start_at, detectedLang)).join(detectedLang === "en" ? ", " : "، ");
        reply = detectedLang === "en" ? `I have ${times} on ${label}. Which time suits you?` : `${label} عندي ${times}. أنهي وقت يناسبك؟`;
      } else {
        reply = detectedLang === "en"
          ? `I don't have an opening for that time on ${label}. Would another time or day work?`
          : `مفيش ميعاد فاضي في الوقت ده ${label}. ينفع وقت تاني أو يوم تاني؟`;
      }
      conversation.msgs.push({ role: "user", content: userText }, { role: "assistant", content: reply });
      persistConversation(msg.phone, targetClinicId, conversation);
      return reply;
    }
  }

  // A chat that has been handed to staff does not book from a bare name (2026-12-13, verifier):
  // the conversation had just promised a person, and a name then wrote an appointment at a time the
  // patient never chose — in Arabic, the first time in the offer list.
  const ctxHanded = conversation.context as { handedOff?: boolean; nameLoopHandedOff?: boolean };
  if (
    (ctxHanded.handedOff || ctxHanded.nameLoopHandedOff) &&
    isValidPatientName(userText.trim()) &&
    !namesClockTime(userText) &&
    !dayPhraseOnly(userText)
  ) {
    return detectedLang === "en"
      ? "I've passed this to the clinic team — someone will reply here."
      : "بعتّ رسالتك لفريق العيادة وهيرد عليك حد هنا.";
  }

  // Pre-process user text to capture patient name ONLY if explicitly stated or asked
  const trimmedText = userText.trim();
  let capturedNameThisTurn = false;
  if (trimmedText && !conversation.context.name) {
    // 1. Explicit naming statement: "اسمي أحمد", "my name is John", "أنا سارة", "I am Alex"
    const explicitPrefixMatch = trimmedText.match(
      /^(?:اسمي\s+|انا\s+|أنا\s+|my name is\s+|i am\s+|i'm\s+)([ء-يa-zA-Z\s]{2,30})$/i
    );
    // 2. Or was the user explicitly asked for their name in the last turn?
    const lastAssistantMsg = conversation.msgs.filter(m => m.role === 'assistant').slice(-1)[0]?.content || "";
    const wasAskedForName = /(?:الاسم|اسمك|اسم حضرتك|ما هو اسمك|باسم مين|اسم مين|your name|what name|what is your name)/i.test(lastAssistantMsg);

    // A time in the message is the patient choosing that time, whatever else the message says
    // (2026-12-13: "Mona, 4 pm" booked the time the engine was holding instead of 4 pm).
    const statedClock = statedClockTime(trimmedText);
    const FILLER =
      /^(?:actually|no|wait|make it|yes|yeah|ok|okay|please|instead|sorry|hi|hello|خليها|خلي|خليه|لا|تمام|طيب|بس|أقصد|اقصد|ماشي|أيوه|ايوه|لو سمحت)$/i;
    // With a time in the message, the name is what is left once the time and the filler are removed.
    const namePart = (() => {
      if (!statedClock) return trimmedText;
      return trimmedText
        .replace(/\d{1,2}(?::\d{2})?\s*(?:am|pm|ص|م|مساءً|مساء|صباحاً|صباح)?/gi, " ")
        .replace(/[،,]/g, " ")
        .replace(/\b(?:actually|no|wait|make it|yes|yeah|ok|okay|please|instead)\b/gi, " ")
        .replace(/(?:لا خلاص|خلاص|لا|تمام|طيب|بس|أقصد|اقصد|خليها|خلي|خليه|ماشي)/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    })();

    let candidateName: string | null = null;
    if (explicitPrefixMatch) {
      candidateName = explicitPrefixMatch[1].trim();
    } else if (wasAskedForName) {
      candidateName = namePart;
    } else if (
      /(?:متاح|available)/iu.test(lastAssistantMsg) &&
      /^[ء-يa-zA-Z\s]{2,30}$/.test(namePart) &&
      !namesClockTime(namePart) &&
      !isBareYes(namePart)
    ) {
      // A bare name answering a reply that said the time is available (2026-12-13 live: «موعد الساعة
      // 6:00 مساءً غداً متاح بكل سرور.» then «أحمد» — the name was never captured, nothing was booked,
      // and the patient was asked to reply "yes" to a time they had already chosen).
      candidateName = namePart;
    }

    // A bare yes, or a filler word, is not a name (2026-12-11, 2026-12-13): "actually 4 pm" stored the
    // patient as "actually", and that lands in the clinic's record.
    if (candidateName && (isBareYes(candidateName) || FILLER.test(candidateName.trim()))) candidateName = null;

    if (candidateName && isValidPatientName(candidateName)) {
      conversation.context.name = candidateName;
      capturedNameThisTurn = true;
      try {
        upsertCustomer({ phone: msg.phone, name: candidateName, language: detectedLang }, activeClinic.id);
      } catch {}
    }

    // The patient's own time wins over anything the engine was holding: they are correcting it, and a
    // correction is the most ordinary thing in a booking (2026-12-13).
    if (statedClock) {
      const history = ((conversation.context as { history?: Array<{ role: string; content: string }> }).history ?? []).slice(-8);
      let day: string | null = parseTargetDate(trimmedText, tz)?.date ?? null;
      for (let i = history.length - 1; !day && i >= 0; i -= 1) {
        day = parseTargetDate(String(history[i]?.content ?? ""), tz)?.date ?? null;
      }
      const heldDay = (conversation.context.proposedSlot as { start_at?: string } | undefined)?.start_at?.slice(0, 10) ?? null;
      const offeredDay = (conversation.context.offeredSlots as { day?: string } | undefined)?.day ?? null;
      if (!day && /\btomorrow\b/i.test(trimmedText)) {
        day = new Date(Date.parse(`${todayInZone(tz)}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      }
      day = day ?? heldDay ?? offeredDay;
      if (day) {
        const slot = slotAt(day, statedClock, activeClinic);
        if (revalidateSlot(slot, activeClinic, conversation.context.doctorName ?? null)) {
          (conversation.context as { proposedSlot?: { start_at: string; end_at: string } }).proposedSlot = slot;
        }
      }
    }
  }

  // A name given while a time is on the table is the least ambiguous thing in the flow, so it books
  // here rather than waiting for the model to have asked for the name (2026-12-13 live: two of twelve
  // runs the model said only "That slot is available.", the name was ignored, and the patient was
  // asked to say "yes"). The engine owns the commit; the model's wording cannot strand a patient who
  // did exactly what was asked.
  // A name given while a time is on the table is the least ambiguous thing in the flow, so it books
  // here rather than waiting for the model to have asked for the name (2026-12-13 live: two of twelve
  // runs the model said only "That slot is available.", the name was ignored, and the patient was
  // asked to say "yes"). The engine owns the commit; the model's wording cannot strand a patient who
  // did exactly what was asked.
  if (capturedNameThisTurn && !conversation.committedWrite) {
    const lastAssistant =
      conversation.msgs.filter((m) => m.role === "assistant").slice(-1)[0]?.content || "";
    // When the last turn itself asked for the name, the name step is already running and owns the
    // confirmation that follows. This path only catches the stranded case, where nothing asked.
    const askedForName = /(?:الاسم|اسمك|اسم حضرتك|ما هو اسمك|your name|what is your name)/i.test(
      lastAssistant,
    );
    const ctxName = conversation.context as {
      proposedSlot?: { start_at: string; end_at: string };
      offeredSlots?: { day: string; times: string[] };
      awaitingNameForSlot?: boolean;
      awaitingServiceForSlot?: boolean;
      doctorName?: string | null;
    };
    // Only a slot the engine itself is holding, never the first line of a printed list: on the
    // refused-treatment turn the model printed a list and said nothing about the treatment, and the
    // first time on it would have been written as a booking nobody chose (round34).
    // The time on the table is the one the engine last told this patient was available: the hold it
    // kept, or the clock time in its own last reply, on the day the patient asked for (2026-12-13
    // live — the model affirmed «الساعة 6:00 مساءً ... متاحة» and the hold had been cleared).
    let nameSlot =
      ctxName.proposedSlot ??
      (getConversationState(msg.phone, activeClinic.id)?.context as { proposedSlot?: { start_at: string; end_at: string } } | undefined)
        ?.proposedSlot;
    // A slot has to be on the table in the conversation, not only in the engine's context: on the
    // refused-treatment turn the model held a slot and said only «تمام.», and a name after it was
    // written as a booking for a treatment the clinic never offered (round34).
    const slotOnTheTable = /(?:متاح|available|\d{1,2}:\d{2}|الساعة\s*\d)/i.test(lastAssistant);
    // An unanswered "which service?" is a booking nobody chose yet: a name alone must not settle it
    // (round34: the model attributed the booking to a treatment the clinic never offered).
    if (
      !ctxName.awaitingNameForSlot &&
      !ctxName.awaitingServiceForSlot &&
      slotOnTheTable &&
      nameSlot
    ) {
      try {
        ctxName.proposedSlot = nameSlot;
        await commitBooking(msg.phone, conversation.context, activeClinic);
        conversation.setState("done");
        (conversation.context as { offeredSlots?: unknown }).offeredSlots = undefined;
        ctxName.proposedSlot = undefined;
        const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
        persistConversation(msg.phone, activeClinic.id, conversation);
        adoptRecentMove(conversation.context, msg.phone, appt, () =>
          persistConversation(msg.phone, activeClinic.id, conversation),
        );
        const header = bookingDoneHeader(conversation.context, detectedLang);
        return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
      } catch (err) {
        if ((err as Error)?.name !== "AppointmentConflictError") {
          logger.warn({ phone: maskPhone(msg.phone), err: (err as Error)?.message }, "name-turn write failed");
        }
      }
    }
  }

  // A sentence about a booking that already happened names a day the patient is not asking for
  // (2026-12-11). It is answered as the reference it is, and no proposal on that day is confirmed.
  {
    const referenceDay = pastReferenceDay(userText, tz);
    if (referenceDay && !isRescheduleIntent(userText) && !isCancelIntent(userText)) {
      const label = dateLabel(referenceDay, detectedLang);
      return detectedLang === "en"
        ? `Got it — you were with us on ${label}. Which day would you like to book?`
        : `تمام، فاهم إنك كنت معانا ${label}. تحب أحجزلك أنهي يوم؟`;
    }
  }

  // A date written with a year that has gone is answered as stale, never dropped (2026-12-11): with
  // no day left to work on, the turn fell through to the model and came back as a bare «تمام».
  {
    const staleDay = pastIsoYearDay(userText, tz);
    const alsoHasBookableDay = !!parseTargetDate(userText, tz);
    if (staleDay && !alsoHasBookableDay && !isRescheduleIntent(userText) && !isCancelIntent(userText)) {
      const label = dateLabel(staleDay, detectedLang);
      return detectedLang === "en"
        ? `That date, ${label}, has already passed, so I can't book it. Which day would you like?`
        : `يوم ${label} عدّى خلاص ومش ممكن أحجز عليه. تحب أحجزلك أنهي يوم؟`;
    }
  }

  // A bare yes to times the bot has just printed books the first of them (2026-12-11). This is a
  // code path, not model judgement: the model kept re-proposing the time it had just refused, so a
  // patient who kept agreeing heard the same refusal forever and nothing was ever written.
  {
    const ctxYes = conversation.context as any;
    // A patient who says "أيوه" again after the booking was written already has it: answering with
    // a fresh booking attempt made one patient three appointments in the measured run (2026-12-11).
    if (conversation.state === "done" && isBareYes(userText)) {
      const mine = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
      if (mine) {
        // The appointment is here because this conversation moved it (2026-12-11 round 28): confirm
        // the move, with both days when the day changed, instead of "you already have one".
        const moved = conversation.context as { movedFrom?: string; movedTo?: string };
        if (moved.movedFrom && moved.movedTo && moved.movedTo === mine.start_at) {
          return ensureConfirmationDetails(
            bookingDoneHeader(conversation.context, detectedLang),
            mine,
            activeClinic,
            detectedLang,
          );
        }
        const label = `${dateLabel(mine.start_at, detectedLang)} ${
          detectedLang === "en" ? "at" : "الساعة"
        } ${formatTime12h(mine.start_at, detectedLang)}`;
        return detectedLang === "en"
          ? `You already have an appointment: ${label}. That is your own booking, so nothing new was created. Would you like to move it or cancel it?`
          : `انت عندك معاد محجوز بالفعل: ${label}. ده حجزك انت، فمفيش حجز جديد اتضاف. تحب تحوله لوقت تاني ولا تلغيه؟`;
      }
    }
    // A bare acknowledgement on a thread that already has a confirmed appointment gets a short
    // acknowledgement, never a new slot (2026-12-11 live: «تمام» produced «أحجزلك 10:00 مساءً؟»).
    {
      const mineNow = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
      const wantsNothing = !namesClockTime(userText) && !/(احجز|أحجز|حجز جديد|موعد جديد|ألغي|الغي|أغير|اغير|أجيل)/i.test(userText);
      // A bare «أيوه» with nothing left to confirm is an acknowledgement too (2026-12-13): it was the
      // one word that still reached the model in this state, and the model answered a finished
      // booking with «تحب الصبح ولا بالليل؟» — a booking question after a confirmation.
      if (mineNow && (isBareAcknowledgement(userText) || isBareYes(userText)) && wantsNothing) {
        // The appointment is only mentioned when it is the subject (2026-12-13). Ahmed's complaint:
        // he asked about the clinic, and a bare «تمام» two turns later brought his booking back up.
        const recent = [
          ...((persistedState?.context?.history ?? []) as Array<{ role: string; content: string }>),
          ...((conversation?.msgs ?? []) as Array<{ role: string; content: string }>),
        ];
        const prevAssistant = [...recent].reverse().find((m) => m.role === "assistant")?.content ?? "";
        const appointmentIsTheSubject = /موعدك|حجزك|تم حجز|الحجز بتاعك|your appointment|your booking|booking is confirmed/i.test(prevAssistant);
        if (!appointmentIsTheSubject) {
          return detectedLang === "en"
            ? "You're welcome. Anything else I can help with?"
            : "العفو، تحت أمرك في أي حاجة تانية؟";
        }
        const label = `${dateLabel(mineNow.start_at, detectedLang)} ${
          detectedLang === "en" ? "at" : "الساعة"
        } ${formatTime12h(mineNow.start_at, detectedLang)}`;
        return detectedLang === "en"
          ? `Noted. Your appointment stands: ${label}. Say the word if you need to change or cancel it.`
          : `تمام، موعدك محفوظ: ${label}. لو محتاج تغيّره أو تلغيه قولّي.`;
      }
    }
    // «مش فاهم» gets one plain question back, not a fresh explanation of the clinic (2026-12-11
    // adversarial pass: it answered «ولا مهندس» and then talked about booking).
    if (isConfusedPatient(userText)) {
      return detectedLang === "en"
        ? "Let me put it simply: would you like to book an appointment, or ask something about the clinic?"
        : "أوضحلك ببساطة: تحب تحجز موعد، ولا عندك سؤال عن العيادة؟";
    }
    // The name a held slot is waiting for arrives as its own message: take it here, or the slot
    // waits for a second yes the patient has no reason to give (2026-12-11).
    // The patient agreed to the time, not to a name: keep the slot held and ask again in other
    // words instead of writing "أيوه" on the appointment (2026-12-11).
    if (ctxYes.awaitingNameForSlot && !conversation.context.name && isBareYes(userText)) {
      ctxYes.proposedSlot = ctxYes.proposedSlot ?? undefined;
      ctxYes.nameAskCount = Number(ctxYes.nameAskCount ?? 0) + 1;
      // A patient answering "yes" over and over is stuck, and "yes" is exactly what they type: the
      // counter is read here too, before the bare-yes exclusion further down (2026-12-13 live — six
      // asks in a row, no booking, no row, no handoff).
      if (ctxYes.nameAskCount > 3) {
        // The hold goes with the handoff (2026-12-13, verifier): a conversation that has just promised
        // a human must not also complete a booking behind it.
        ctxYes.awaitingNameForSlot = false;
        ctxYes.proposedSlot = undefined;
        ctxYes.nameAskCount = 0;
        ctxYes.handedOff = true;
        persistConversation(msg.phone, activeClinic.id, conversation);
        return queueMissingInformation(msg, detectedLang);
      }
      persistConversation(msg.phone, activeClinic.id, conversation);
      return nameReask(detectedLang, ctxYes.nameAskCount - 1);
    }
    if (
      ctxYes.awaitingNameForSlot &&
      !conversation.context.name &&
      isValidPatientName(userText.trim()) &&
      !dayPhraseOnly(userText)
    ) {
      conversation.context.name = userText.trim();
      try {
        upsertCustomer({ phone: msg.phone, name: conversation.context.name, language: detectedLang }, activeClinic.id);
      } catch {}
    }
    // A held slot waits for a name, not for a model proposal (2026-12-11 round 20). An answer the
    // validator refused — «تمام الدين» before the list matched whole messages, or any other sentence
    // — fell through to the model, which re-proposed the held slot and booked it as «مريض».
    // A patient who asks for another day or time while the name is owed is asking for that, not
    // answering the name question (2026-12-11 round 21): the held slot was swallowed four times and
    // the copy promised «قولي وأنا أظبطه» while nothing happened. The held slot is dropped and the
    // turn is handled as the request it is.
    const heldStart = (ctxYes.proposedSlot as { start_at?: string } | undefined)?.start_at;
    const askedDay = parseTargetDate(userText, tz);
    const askedTime = /\b(\d{1,2})[:.](\d{2})\b/.exec(userText);
    const askedTime24 = askedTime
      ? `${String(Number(askedTime[1])).padStart(2, "0")}:${askedTime[2]}`
      : null;
    // A message that is a name is the name, whatever day words it contains (2026-12-11 round 22):
    // «سارة الجمعة» was read as a request for Friday and answered with the closed-day notice.
    const answerIsTheName = isValidPatientName(userText.trim()) && !dayPhraseOnly(userText);
    // A title on something that is not a name («د. بكرة») is an answer to the name question, so it
    // is re-asked rather than read as a day request (2026-12-11 round 22).
    const answerHasTitle = /^\s*(?:د\s*\.?|الدكتوره?|دكتوره?|أ\s*\.|ا\s*\.|م\s*\.)\s+/.test(userText);
    const wantsOtherDay =
      !answerIsTheName && !answerHasTitle && !!askedDay && !!heldStart && askedDay.date !== heldStart.slice(0, 10);
    const wantsOtherTime = !!askedTime24 && !!heldStart && askedTime24 !== heldStart.slice(11, 16);
    // A time the patient states while the slot is held is handled here, not left to the model
    // (2026-12-11 round 22): «خليها 12:00» got a bare «تمام» and no time at all.
    if (wantsOtherTime && ctxYes.awaitingNameForSlot && heldStart && !conversation.context.name) {
      const day = heldStart.slice(0, 10);
      const moved = listAvailableSlots(day, activeClinic, conversation.context.doctorName ?? null).find(
        (sl) => sl.start_at.slice(11, 16) === askedTime24,
      );
      if (moved) {
        ctxYes.proposedSlot = { start_at: moved.start_at, end_at: moved.end_at };
        ctxYes.nameAskCount = Number(ctxYes.nameAskCount ?? 0) + 1;
        persistConversation(msg.phone, activeClinic.id, conversation);
        const when = `${dateLabel(moved.start_at, detectedLang)} ${
          detectedLang === "en" ? "at" : "الساعة"
        } ${formatTime12h(moved.start_at, detectedLang)}`;
        return detectedLang === "en"
          ? `I'll book ${when}. What name shall I put on the appointment?`
          : `هحجزلك ${when}. اسم حضرتك إيه؟`;
      }
    }
    if (ctxYes.awaitingNameForSlot && (wantsOtherDay || wantsOtherTime)) {
      ctxYes.awaitingNameForSlot = false;
      ctxYes.proposedSlot = undefined;
      ctxYes.nameAskCount = 0;
      persistConversation(msg.phone, activeClinic.id, conversation);
    }
    // A day phrase that names no single day («الأسبوع الجاي») is answered as a day question, never
    // as a name and never with the name question (2026-12-11 round 23).
    if (ctxYes.awaitingNameForSlot && !conversation.context.name && dayPhraseOnly(userText)) {
      ctxYes.awaitingNameForSlot = false;
      ctxYes.proposedSlot = undefined;
      persistConversation(msg.phone, activeClinic.id, conversation);
      return dayQuestion(userText, detectedLang);
    }
    if (
      ctxYes.awaitingNameForSlot &&
      !conversation.context.name &&
      !isBareYes(userText) &&
      !isCancelIntent(userText) &&
      !isRescheduleIntent(userText)
    ) {
      ctxYes.nameAskCount = Number(ctxYes.nameAskCount ?? 0) + 1;
      // A patient stuck being asked for the name is handed to the staff, never looped
      // (2026-12-13 live: «I still need the name» four times and no appointment ever written).
      if (ctxYes.nameAskCount > 3) {
        ctxYes.awaitingNameForSlot = false;
        // The hold goes with the handoff (2026-12-13, verifier): keeping it let a conversation that had
        // just promised a human also complete a booking — in Arabic at the first time in the offer list,
        // which is a time nobody chose.
        ctxYes.proposedSlot = undefined;
        ctxYes.nameAskCount = 0;
        persistConversation(msg.phone, activeClinic.id, conversation);
        return queueMissingInformation(msg, detectedLang);
      }
      persistConversation(msg.phone, activeClinic.id, conversation);
      // The question names the time being held, so a patient who has just changed it hears the new one
      // (2026-12-13: «خليها 12:00» was answered with a question that never mentioned 12:00).
      {
        const heldNow = ctxYes.proposedSlot as { start_at?: string } | undefined;
        if (heldNow?.start_at) {
          const when = `${dateLabel(heldNow.start_at, detectedLang)} ${
            detectedLang === "en" ? "at" : "الساعة"
          } ${formatTime12h(heldNow.start_at, detectedLang)}`;
          const ask = nameReask(detectedLang, ctxYes.nameAskCount - 1);
          return detectedLang === "en" ? `I'll book ${when}. ${ask}` : `هحجزلك ${when}. ${ask}`;
        }
      }
      return nameReask(detectedLang, ctxYes.nameAskCount - 1);
    }
    const heldSlot =
      ctxYes.awaitingNameForSlot && conversation.context.name
        ? (ctxYes.proposedSlot as { start_at: string; end_at: string } | undefined)
        : undefined;
    const choice =
      heldSlot
        ? { slot: heldSlot, source: "held" as const }
        : bareYesChoice(
            conversation.state,
            ctxYes.proposedSlot as { start_at: string; end_at: string } | undefined,
            ctxYes.offeredSlots,
            activeClinic,
            conversation.context.doctorName ?? null,
            userText,
          );
    // A yes to a time that has gone is answered, never quietly redirected to the next one.
    const askedAbout =
      choice === null && isBareYes(userText)
        ? (ctxYes.proposedSlot as { start_at: string; end_at: string } | undefined) ??
          (ctxYes.offeredSlots?.times?.[0]
            ? slotAt(String(ctxYes.offeredSlots.day), ctxYes.offeredSlots.times[0], activeClinic)
            : undefined)
        : undefined;
    if (choice || askedAbout) {
      const yesSlot = choice?.slot ?? askedAbout!;
      // A doctor change while the slot was held, where the two doctors keep different appointment
      // lengths (2026-12-11 round 23): the held end time belongs to the other doctor's grid, so the
      // write would refuse with "that time has gone" — which reads as another patient taking it.
      // Nothing was taken. Say what actually happened and re-offer the new doctor's own times.
      {
        const lenReply = heldSlotLengthReply(
          activeClinic,
          yesSlot,
          conversation.context.doctorName ?? null,
          detectedLang,
        );
        if (lenReply) {
          conversation.context.proposedSlot = undefined;
          conversation.setState("choosing_slot");
          conversation.msgs.push({ role: "assistant", content: lenReply });
          persistConversation(msg.phone, activeClinic.id, conversation);
          logger.info({ phone: maskPhone(msg.phone), doctor: conversation.context.doctorName }, "held slot length differs on the new doctor");
          return lenReply;
        }
      }
      const when = `${dateLabel(yesSlot.start_at, detectedLang)} ${
        detectedLang === "en" ? "at" : "الساعة"
      } ${formatTime12h(yesSlot.start_at, detectedLang)}`;
      // The slot is held while the turn still reaches the model (2026-12-11 round 22): the model may
      // know the patient's name already, and asking here threw that away — a patient who gave a name
      // on the model side was asked for it again, and a script that then said yes got nothing
      // written. The post-model guard asks for the name when nothing came back.
      let heldForName = false;
      if (choice && !conversation.context.name) {
        ctxYes.proposedSlot = yesSlot;
        ctxYes.awaitingNameForSlot = true;
        conversation.setState("collecting_details");
        persistConversation(msg.phone, activeClinic.id, conversation);
        heldForName = true;
      }
      if (heldForName) {
        // nothing else in this block: the model call below decides, and the guard after it asks.
      } else if (choice) {
        ctxYes.awaitingNameForSlot = false;
        ctxYes.proposedSlot = yesSlot;
        let wrote = false;
        try {
          await commitBooking(msg.phone, conversation.context, activeClinic);
          wrote = true;
        } catch (err) {
          // A multi-service clinic asks before it writes (2026-12-11 round 23): the slot stays held
          // and the patient is asked which service, never an apology for a turn that did nothing.
          if ((err as Error)?.name === "NameRequiredError") {
      const held = conversation.context.proposedSlot as { start_at: string; end_at: string } | undefined;
      // The day phrase the model tried to use as the name is the patient's actual question.
      if (dayPhraseOnly(userText)) {
        conversation.context.proposedSlot = undefined;
        persistConversation(msg.phone, activeClinic.id, conversation);
        return dayQuestion(userText, detectedLang);
      }
      if (held) return askForName(conversation, msg.phone, activeClinic.id, held, detectedLang);
    }
    if (err instanceof ServiceRequiredError) {
            const list = err.options
              .map((o) => (detectedLang === "en" ? toEnglishService(o) : o))
              .join(detectedLang === "en" ? " or " : " ولا ");
            ctxYes.awaitingServiceForSlot = true;
            ctxYes.awaitingNameForSlot = false;
            conversation.setState("collecting_details");
            persistConversation(msg.phone, activeClinic.id, conversation);
            const when = `${dateLabel(yesSlot.start_at, detectedLang)} ${
              detectedLang === "en" ? "at" : "الساعة"
            } ${formatTime12h(yesSlot.start_at, detectedLang)}`;
            const question =
              detectedLang === "en"
                ? `Before I book ${when}: which service is the appointment for, ${list}?`
                : `قبل ما أحجز ${when}: الموعد لأي خدمة، ${list}؟`;
            conversation.msgs.push({ role: "assistant", content: question });
            return question;
          }
          // Only a slot that went in the meantime is handled here; anything else is a real failure.
          if ((err as Error)?.name !== "AppointmentConflictError") throw err;
          const lenReply = heldSlotLengthReply(
            activeClinic,
            yesSlot,
            conversation.context.doctorName ?? null,
            detectedLang,
          );
          if (lenReply) {
            conversation.context.proposedSlot = undefined;
            ctxYes.awaitingNameForSlot = false;
            conversation.msgs.push({ role: "assistant", content: lenReply });
            persistConversation(msg.phone, activeClinic.id, conversation);
            return lenReply;
          }
        }
        if (wrote) {
          conversation.setState("done");
          ctxYes.offeredSlots = undefined;
          ctxYes.proposedSlot = undefined;
          const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
          persistConversation(msg.phone, activeClinic.id, conversation);
          adoptRecentMove(conversation.context, msg.phone, appt, () =>
            persistConversation(msg.phone, activeClinic.id, conversation),
          );
          const header = bookingDoneHeader(conversation.context, detectedLang);
          return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
        }
      }
      // The time went while the patient was saying yes: say what actually happened and offer the
      // next real openings. Every one of these used to be told as «اتحجز قبل رسالتك بلحظة», a race
      // with another patient, even when nothing had been taken and the clinic's own schedule had
      // moved (2026-12-11).
      const goneClinic = getClinicById(activeClinic.id) ?? activeClinic;
      const gone = slotGoneReason(
        { start_at: yesSlot.start_at, end_at: yesSlot.end_at } as any,
        goneClinic,
        conversation.context.doctorName ?? null,
      );
      const goneWhy =
        gone === "taken"
          ? detectedLang === "en" ? "was taken a moment ago" : "اتحجز قبل رسالتك بلحظة"
          : gone === "changed"
            ? detectedLang === "en"
              ? "is no longer on the clinic's schedule - the times changed since I offered it"
              : "مش في مواعيد العيادة دلوقتي، المواعيد اتغيرت من وقت ما عرضته عليك"
            : gone === "past"
              ? detectedLang === "en" ? "has already passed" : "عدّى خلاص"
              : gone === "notice"
                ? detectedLang === "en"
                  ? "is inside the notice the clinic needs before an appointment"
                  : "أقرب من المدة اللي العيادة بتحتاج إشعار قبلها"
                : gone === "horizon"
                  ? detectedLang === "en"
                    ? "is further ahead than the clinic takes bookings"
                    : "أبعد من أقصى مدة العيادة بتحجز لها"
                  : gone === "closed"
                ? detectedLang === "en" ? "is on a day the clinic is closed" : "في يوم العيادة مقفولة فيه"
                : detectedLang === "en" ? "isn't available now" : "مش متاح دلوقتي";
      if (heldForName) {
        // The slot is still held and the name is still owed: the model call below takes this turn.
        // (The block returns above only for a slot that went or was refused.)
        conversation.setState("collecting_details");
      } else {
      conversation.setState("choosing_slot");
      ctxYes.proposedSlot = undefined;
      ctxYes.awaitingNameForSlot = false;
      const day = String(yesSlot.start_at).slice(0, 10);
      const pool = listAvailableSlots(
        day,
        getClinicById(activeClinic.id) ?? activeClinic,
        conversation.context.doctorName ?? null,
      ).filter((s2) => s2.start_at !== yesSlot.start_at);
      // Re-offer around the hour the patient asked for, not from the start of the day (2026-12-11
      // round 25): a 11:00 refusal used to come back with 9:00, 9:30, 10:00.
      const afterAsked = pool.filter((s2) => s2.start_at >= yesSlot.start_at);
      const next = (afterAsked.length ? afterAsked : pool).slice(0, 3);
      if (next.length) ctxYes.offeredSlots = { day, times: next.map((s2) => s2.start_at.slice(11, 16)) };
      persistConversation(msg.phone, activeClinic.id, conversation);
      const asked = formatTime12h(yesSlot.start_at, detectedLang);
      if (!next.length) {
        return detectedLang === "en"
          ? `${asked} ${goneWhy} and nothing is free that day. Which day suits you?`
          : `${asked} ${goneWhy} ومفيش مواعيد فاضية اليوم ده. أنهي يوم يناسبك؟`;
      }
      const times = next
        .map((s2) => formatTime12h(s2.start_at, detectedLang))
        .join(detectedLang === "en" ? ", " : "، ");
      return detectedLang === "en"
        ? `Sorry, ${asked} ${goneWhy}. The nearest open times are ${times}. Which one suits you?`
        : `معلش، ${asked} ${goneWhy}. أقرب مواعيد فاضية: ${times}. تحب أنهي واحد؟`;
      }
    }
  }

  // The service on a multi-service clinic must come from the patient (2026-12-11 round 26). A
  // service the model inferred on its own is not a choice: two services are two prices, and a bare
  // "yes" must not pick one. Once the patient says it, it stays theirs for the rest of the thread.
  {
    const said = resolveService(activeClinic, userText);
    if (said) conversation.context.patientService = said;
  }

  let result: LlmReply;
  try {
    result = await conversation.handle(userText);
  } catch (err) {
    // A multi-service clinic will not write a booking until the service is known (2026-12-11 round
    // 23). The slot stays held while the patient answers; the next turn resolves the service and
    // commits. Nothing was written.
    if (err instanceof ServiceRequiredError) {
      const ctxSvc = conversation.context as {
        proposedSlot?: { start_at: string; end_at: string };
        awaitingServiceForSlot?: boolean;
      };
      if (ctxSvc.proposedSlot) {
        ctxSvc.awaitingServiceForSlot = true;
        conversation.setState("collecting_details");
        persistConversation(msg.phone, activeClinic.id, conversation);
      }
      const list = err.options
        .map((o) => (detectedLang === "en" ? toEnglishService(o) : o))
        .join(detectedLang === "en" ? " or " : " ولا ");
      const held = ctxSvc.proposedSlot;
      const when = held
        ? `${dateLabel(held.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(held.start_at, detectedLang)}`
        : "";
      const question =
        detectedLang === "en"
          ? `Before I book${when ? ` ${when}` : ""}: which service is the appointment for, ${list}?`
          : `قبل ما أحجز${when ? ` ${when}` : ""}: الموعد لأي خدمة، ${list}؟`;
      conversation.msgs.push({ role: "assistant", content: question });
      persistConversation(msg.phone, activeClinic.id, conversation);
      logger.info({ phone: maskPhone(msg.phone), options: err.options.length }, "asked for the service before booking");
      return question;
    }
    if (err instanceof AppointmentConflictError) {
      {
        const held = conversation.context.proposedSlot as
          | { start_at: string; end_at: string }
          | undefined;
        const lenReply =
          held && heldSlotLengthReply(activeClinic, held, conversation.context.doctorName ?? null, detectedLang);
        if (lenReply) {
          conversation.context.proposedSlot = undefined;
          conversation.msgs.push({ role: "assistant", content: lenReply });
          persistConversation(msg.phone, activeClinic.id, conversation);
          return lenReply;
        }
      }
      // Two patients confirmed the same slot at the same moment: the loser gets the nearest
      // real openings instead of a 500 and a silently lost booking.
      const day = todayInZone(activeClinic.tz);
      const next = listMultiDayAvailableSlots(day, 2, activeClinic, conversation?.context.doctorName ?? null)
        .flatMap((d) => d.slots)
        .slice(0, 3);
      const times = next
        .map((sl) => formatTime12h(sl.start_at, detectedLang))
        .join(detectedLang === "en" ? ", " : "، ");
      deleteSession(activeClinic.id, msg.phone);
      upsertConversationState(msg.phone, { state: "welcome", context: {} }, activeClinic.id);
      logger.warn({ phone: maskPhone(msg.phone), openings: next.length }, "booking lost the slot race");
      // Never offer an empty list (2026-12-10): under a locked database the lookup returned
      // nothing and the patient read «أقرب مواعيد فاضية: .» — a sentence with no times in it.
      // Without a real opening the apology is the honest answer.
      if (next.length === 0) return transientReply(detectedLang);
      return detectedLang === "en"
        ? `Sorry, that time was taken a moment ago. The nearest open times are: ${times}. Which one suits you?`
        : `معلش، الميعاد ده اتحجز قبل رسالتك بلحظة. أقرب مواعيد فاضية: ${times}. تحب أنهي واحد؟`;
    }
    throw err;
  }

  // The patient answered the service question (2026-12-11 round 23). The slot was held for it, so
  // resolve the service here, write the booking when the name is known, and otherwise ask for the
  // name with the slot still held.
  {
    const ctxSvc = conversation.context as {
      proposedSlot?: { start_at: string; end_at: string };
      awaitingServiceForSlot?: boolean;
      awaitingNameForSlot?: boolean;
      reason?: string;
    };
    if (ctxSvc.awaitingServiceForSlot && ctxSvc.proposedSlot) {
      const picked = resolveService(activeClinic, userText);
      if (picked) {
        const when = `${dateLabel(ctxSvc.proposedSlot.start_at, detectedLang)} ${
          detectedLang === "en" ? "at" : "الساعة"
        } ${formatTime12h(ctxSvc.proposedSlot.start_at, detectedLang)}`;
        ctxSvc.reason = picked;
        ctxSvc.awaitingServiceForSlot = false;
        if (!conversation.context.name) {
          ctxSvc.awaitingNameForSlot = true;
          conversation.setState("collecting_details");
          persistConversation(msg.phone, activeClinic.id, conversation);
          const question =
            detectedLang === "en"
              ? `I'll book ${when} for ${picked}. What name shall I put on the appointment?`
              : `هحجزلك ${when} ${picked}. اسم حضرتك إيه؟`;
          conversation.msgs.push({ role: "assistant", content: question });
          return question;
        }
        // The turn may have written this very slot already (the model path runs before this block).
        // Then the row exists, the service answer is all that was missing, and this is a
        // confirmation — not a time that went while the service was being chosen (round 27).
        const alreadyMine = (() => {
          const held = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
          const want = (ctxSvc.proposedSlot as { start_at?: string } | undefined)?.start_at;
          return !!(held && want && held.start_at === want);
        })();
        try {
          if (!alreadyMine) await commitBooking(msg.phone, conversation.context, activeClinic);
        } catch (err) {
          if ((err as Error)?.name === "AppointmentConflictError" || err instanceof ServiceRequiredError) {
            // The time went while the service was being chosen: say so, never book a different one.
            ctxSvc.proposedSlot = undefined;
            persistConversation(msg.phone, activeClinic.id, conversation);
            return detectedLang === "en"
              ? "Sorry, that time was taken while we were sorting the service. Which day and time suit you?"
              : "معلش، الميعاد ده اتحجز وإحنا بنظبط الخدمة. تحب أنهي يوم ووقت يناسبك؟";
          }
          throw err;
        }
        conversation.setState("done");
        ctxSvc.proposedSlot = undefined;
        (conversation.context as { offeredSlots?: unknown }).offeredSlots = undefined;
        const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
        persistConversation(msg.phone, activeClinic.id, conversation);
        adoptRecentMove(conversation.context, msg.phone, appt, () =>
          persistConversation(msg.phone, activeClinic.id, conversation),
        );
        const header = bookingDoneHeader(conversation.context, detectedLang);
        return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
      }
    }
  }

  // A promise only a human can keep is cut here, and the confirmation is completed from the
  // appointment row so a thin model answer can never leave out doctor, time or price.
  result = stripUnbackedPromise(result, detectedLang);

  // The name was captured this turn, or the patient gave it on an earlier turn: either way, asking
  // for it again reads as not listening. Live 2026-12-10: the patient said «اسمي أحمد» once and was
  // asked for the name three times, because this guard only ran on the turn that captured it.
  if (capturedNameThisTurn || conversation.context.name) {
    const withoutAsk = dropRepeatedNameRequest(result.reply, detectedLang);
    if (withoutAsk !== result.reply) result = { ...result, reply: withoutAsk };
  }

  // The model's own extraction counts as a name: a yes is only re-asked when no name is known at all.
  const modelSaidName =
    result.patient_name && isValidPatientName(result.patient_name) ? result.patient_name : null;
  // A yes to a time the model just proposed, with no name yet: ask for the name here, with the slot
  // held, instead of sending a thin «تمام» back (2026-12-11). The reply left the patient nothing to
  // answer, and the next bare yes was then written into the name field.
  // A yes with a slot and a name that wrote nothing (2026-12-11 round 23). Round 22 relayed the
  // model's «تمام» here — the name was known (the model returned it, and the flow had already copied
  // it into the context), no booking was written, and nothing was asked. Either write it or ask.
  if (
    result.action === "book-something" &&
    result.slot &&
    (isBareYes(userText) || isJustATime(userText)) &&
    !conversation.committedWrite
  ) {
    const yesSlot = result.slot;
    const nameNow = conversation.context.name ?? modelSaidName;
    if (nameNow) {
      conversation.context.name = nameNow;
      conversation.context.proposedSlot = yesSlot;
      try {
        await commitBooking(msg.phone, conversation.context, activeClinic);
        conversation.setState("done");
        (conversation.context as { offeredSlots?: unknown }).offeredSlots = undefined;
        (conversation.context as { proposedSlot?: unknown }).proposedSlot = undefined;
        const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
        persistConversation(msg.phone, activeClinic.id, conversation);
        adoptRecentMove(conversation.context, msg.phone, appt, () =>
          persistConversation(msg.phone, activeClinic.id, conversation),
        );
        const header = bookingDoneHeader(conversation.context, detectedLang);
        return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
      } catch (err) {
        if (err instanceof ServiceRequiredError) {
          const list = err.options
            .map((o) => (detectedLang === "en" ? toEnglishService(o) : o))
            .join(detectedLang === "en" ? " or " : " ولا ");
          (conversation.context as { awaitingServiceForSlot?: boolean }).awaitingServiceForSlot = true;
          conversation.setState("collecting_details");
          persistConversation(msg.phone, activeClinic.id, conversation);
          return detectedLang === "en"
            ? `Which service is the appointment for, ${list}?`
            : `الموعد لأي خدمة، ${list}؟`;
        }
        // The time went, or the write could not be made: say what happened instead of a 500. The
        // model's own reply is not relayed as a booking confirmation — nothing was written.
        if ((err as Error)?.name !== "AppointmentConflictError") {
          logger.warn({ phone: maskPhone(msg.phone), err: (err as Error)?.message }, "yes-turn write failed; nothing written");
        }
        // The write keeps failing: the patient is handed to the staff rather than asked for a name
        // they have already given (2026-12-13 live: «I still need the name» four times, no booking).
        {
          const ctxFail = conversation.context as {
            bookingWriteFailures?: number;
            awaitingNameForSlot?: boolean;
            proposedSlot?: unknown;
          };
          ctxFail.bookingWriteFailures = Number(ctxFail.bookingWriteFailures ?? 0) + 1;
          if (ctxFail.bookingWriteFailures >= 2) {
            ctxFail.awaitingNameForSlot = false;
            ctxFail.proposedSlot = undefined;
            ctxFail.bookingWriteFailures = 0;
            persistConversation(msg.phone, activeClinic.id, conversation);
            return queueMissingInformation(msg, detectedLang);
          }
        }
      }
    }
    // The engine owns the name step (2026-12-13). Live English: the model asked for the name in its
    // own words, so this block stood down and no slot was held; the patient answered "Ahmed", the
    // model claimed a booking, the claim guard correctly said nothing was booked, and the booking was
    // lost 2 of 2. Whatever the model wrote, the slot is held here and the question is the engine's
    // own, so the next turn lands on the held-slot commit path exactly as it does in Arabic.
    const ctxModelYes = conversation.context as {
      proposedSlot?: { start_at: string; end_at: string };
      awaitingNameForSlot?: boolean;
      nameAskCount?: number;
    };
    // Every ask counts, including the ones a bare "yes" triggers, so the loop reaches its exit
    // (2026-12-13 live: six «I still need the name» in a row, no row, no handoff).
    ctxModelYes.nameAskCount = Number(ctxModelYes.nameAskCount ?? 0) + 1;
    if (ctxModelYes.nameAskCount > 3) {
      // Held slot kept, for the same reason (2026-12-13).
      persistConversation(msg.phone, activeClinic.id, conversation);
      return queueMissingInformation(msg, detectedLang);
    }
    ctxModelYes.proposedSlot = yesSlot;
    ctxModelYes.awaitingNameForSlot = true;
    conversation.setState("collecting_details");
    const when = `${dateLabel(yesSlot.start_at, detectedLang)} ${
      detectedLang === "en" ? "at" : "الساعة"
    } ${formatTime12h(yesSlot.start_at, detectedLang)}`;
    const question =
      detectedLang === "en"
        ? `I'll book ${when}. What name shall I put on the appointment?`
        : `هحجزلك ${when}. اسم حضرتك إيه؟`;
    conversation.msgs.push({ role: "assistant", content: question });
    persistConversation(msg.phone, activeClinic.id, conversation);
    return question;
  }

  // The patient named a day and the model answered with a question that ignores it (2026-12-11
  // round 21): the day was parsed but nothing offered it, so the turn read as if no day had been
  // named at all. Answer with that day's real openings.
  if (result.action === "reply" && !result.slot) {
    const namedDay = parseTargetDate(userText, tz);
    // A time the patient stated is a time this turn is about, so the openings must not replace the
    // model's own answer (2026-12-13, Arabic): «الموعد ده متاح. من فضلك ما اسمك؟» was replaced by the
    // day's first three openings while the engine held the patient's 3 PM — the patient was shown
    // 9:00, 9:30 and 10:00 and booked at 3:00.
    const asksForTime =
      /\d{1,2}[:.]\d{2}/.test(result.reply) ||
      // Only a time that is actually being held is a time this turn is about: a bare date in the
      // message ("عايز أحجز يوم 2026-12-17") must still get that day's openings (2026-12-13).
      (namesClockTime(userText) && !!(conversation.context as { proposedSlot?: unknown }).proposedSlot);
    const dayNumber = namedDay ? String(Number(namedDay.date.slice(8, 10))) : null;
    const namesDay =
      !!dayNumber && (new RegExp(`(?:^|\\D)${dayNumber}(?:\\D|$)`).test(result.reply) ||
        result.reply.includes(namedDay!.date) ||
        result.reply.includes(dateLabel(namedDay!.date, detectedLang)));
    // The openings answer a question about the day or the time, and nothing else (2026-12-11 round
    // 22): they used to replace a service question — «تحب كشف ولا استشارة؟» — so the service was
    // never asked and the booking took the default one and its price.
    const replyAsksSomethingElse =
      /كشف|استشارة|خدمة|خدمات|سعر|كام|بكام|دكتور|طبيب|مع مين|تخصص|service|price|doctor|specialty/i.test(result.reply);
    const replyAsksAboutTime = /امتى|إمتى|وقت|ميعاد|موعد|\btime\b|\bwhen\b/i.test(result.reply);
    const replyIsAcknowledgment =
      isBareYes(result.reply) || /^\s*(?:تمام|طيب|ماشي|حاضر|ok|okay|sure|fine)[.!،\s]*$/i.test(result.reply);
    const mayOffer = (replyIsAcknowledgment || replyAsksAboutTime) && !replyAsksSomethingElse;
    if (namedDay && mayOffer && namedDay.date >= nowNaiveInZone(tz).slice(0, 10) && !asksForTime && !namesDay) {
      const openSlots = listAvailableSlots(namedDay.date, activeClinic, conversation.context.doctorName ?? null).slice(0, 3);
      const label = dateLabel(namedDay.date, detectedLang);
      const times = openSlots.map((s) => formatTime12h(s.start_at, detectedLang)).join(detectedLang === "en" ? ", " : "، ");
      if (openSlots.length > 0) {
        (conversation.context as any).offeredSlots = {
          day: namedDay.date,
          times: openSlots.map((s) => s.start_at.slice(11, 16)),
        };
        result = {
          ...result,
          reply:
            detectedLang === "en"
              ? `For ${label} I have ${times}. Which one suits you?`
              : `يوم ${label} فيه ${times}. أنهي ميعاد يناسبك؟`,
        };
      }
    }
  }

  // A date the patient named that the clinic (or their doctor) is closed on gets a truthful
  // "closed" answer with the next real opening. Live testing caught the model ignoring a
  // holiday and offering the next day's slots as if they were the requested day's.
  {
    const doctor = conversation.context.doctorName ?? null;
    const target = parseTargetDate(userText, activeClinic.tz);
    const proposedDay = result.slot ? result.slot.start_at.slice(0, 10) : null;
    const namedWeekdayIdx = namedWeekday(userText);
    let askedDateClarification = false;
    if (target && namedWeekdayIdx !== null) {
      const isoDow = new Date(`${target.date}T00:00:00Z`).getUTCDay();
      if (isoDow !== namedWeekdayIdx) {
        // "الأربعاء 2026-12-10" where that date is actually a Thursday: ask which one.
        const byName = new Date(
          new Date(`${target.date}T00:00:00Z`).getTime() +
            ((namedWeekdayIdx - isoDow + 7) % 7) * 86_400_000,
        )
          .toISOString()
          .slice(0, 10);
        result = {
          ...result,
          action: "reply",
          slot: null,
          reply:
            detectedLang === "en"
              ? `Just to be sure — do you mean ${byName} (the coming ${["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][namedWeekdayIdx]}) or ${target.date}?`
              : `تقصد ${byName} (${["الأحد","الاثنين","الثلاثاء","الأربعاء","الخميس","الجمعة","السبت"][namedWeekdayIdx]} الجاي) ولا ${target.date}؟`,
        };
        askedDateClarification = true;
      }
    }
    // A proposed booking on a closed day is always rejected. A closed day the patient merely
    // mentioned is answered truthfully only when the model did not already say it is closed —
    // and never at the cost of a booking the patient asked for on a different, open day.
    const proposedClosed =
      !askedDateClarification &&
      proposedDay &&
      closedDayReply(activeClinic, proposedDay, doctor, detectedLang)
        ? proposedDay
        : null;
    const targetClosed =
      !askedDateClarification &&
      target &&
      closedDayReply(activeClinic, target.date, doctor, detectedLang)
        ? target.date
        : null;
    const closedDay =
      proposedClosed ??
      (result.action === "reply" && !mentionsClosed(result.reply) ? targetClosed : null);
    if (closedDay) {
      const notice = closedDayReply(activeClinic, closedDay, doctor, detectedLang);
      if (notice) {
        result = { ...result, action: "reply", slot: null, reply: notice };
      }
    }
  }

  // Every time the bot offers must exist on the clinic's real grid. If the model invented
  // one, replace the offer with the actual nearest openings.
  let recordedOfferThisTurn = false;
  if (result.action === "reply" && result.reply) {
    // The engine's own refusal re-offer is already built from the real list; running the offer
    // sanitiser over it rewrote the refusal into a plain offer (2026-12-10).
    const cleaned = conversation.lastRefusalReply ? null : sanitizeOfferedTimes(
      result.reply,
      activeClinic,
      conversation.context.doctorName ?? null,
      userText,
      detectedLang,
      new Date(),
      conversation.msgs
        .filter((m) => m.role === "user")
        .slice(0, -1)
        .slice(-2)
        .map((m) => m.content)
        .join(" "),
      (info) => {
        recordedOfferThisTurn = true;
        conversation.context.offeredSlots = info;
        // The bot just printed times for another day: it is no longer asking about the slot it was
        // confirming, so a yes now means the list it printed (2026-12-11). Without this the
        // confirmation stayed on the table and the patient's yes booked the day they had rejected.
        const proposed = conversation.context.proposedSlot as { start_at?: string } | undefined;
        if (proposed?.start_at && String(proposed.start_at).slice(0, 10) !== info.day) {
          conversation.context.proposedSlot = undefined;
        }
      },
    );
    if (cleaned) result = { ...result, reply: cleaned };
    const honest = stripFalseCompletionClaim(result.reply ?? "");
    if (honest) result = { ...result, reply: honest };
    const addressed = ensureAddressOnLocationQuestion(
      result.reply ?? "",
      userText,
      detectedLang === "en" ? activeClinic.address_en || activeClinic.address : activeClinic.address,
      detectedLang === "en" ? "en" : "ar",
    );
    if (addressed) result = { ...result, reply: addressed };
  }

  // Two behaviours a prompt alone cannot hold: a vague "any time" must become a concrete
  // offer, and "why is it not available?" may only be answered with what the data holds.
  if (result.action === "reply") {
    const upcoming = listMultiDayAvailableSlots(
      todayInZone(activeClinic.tz),
      2,
      activeClinic,
      conversation?.context.doctorName ?? null,
    ).flatMap((d) => d.slots);
    result = answerOffTopic(result, userText, detectedLang);
    // The same complaint a second time gets the clinic's number, not another apology.
    const userTurns = conversation.msgs.filter((m) => m.role === "user");
    const previousUserText = userTurns.length >= 2 ? userTurns[userTurns.length - 2].content : "";
    result = escalateRepeatedComplaint(
      result,
      userText,
      previousUserText,
      activeClinic.phone ?? "",
      detectedLang,
    );
    if (result.reason === "complaint") {
      // An angry patient who has said the same thing twice goes to the front of the staff queue.
      try {
        createNotification({
          clinic_id: activeClinic.id,
          kind: "complaint",
          phone: msg.phone,
          patient_name: conversation.context.name ?? null,
          message: userText,
          bot_reply: result.reply,
          detail: { repeat: true },
          at: new Date().toISOString(),
        });
      } catch (err) {
        logger.warn({ err }, "complaint: could not queue the handoff");
      }
    }
    const lastBotText = [...conversation.msgs].reverse().find((m) => m.role === "assistant")?.content ?? "";
    if (upcoming.length > 0 && !result.slot) {
      result = resolveBareYes(
        result,
        userText,
        lastBotText,
        activeClinic.doctors?.[0]?.name ?? null,
        upcoming[0],
        formatTime12h(upcoming[0].start_at, detectedLang),
        detectedLang,
      );
    }
    if (isVagueAgreement(userText) && !result.slot && upcoming.length > 0) {
      const first = upcoming[0];
      result = proposeFirstSlot(
        result,
        first,
        formatTime12h(first.start_at, detectedLang),
        activeClinic.doctors?.[0]?.name ?? null,
        detectedLang,
      );
    } else {
      const nearest = upcoming
        .slice(0, 3)
        .map((sl) => formatTime12h(sl.start_at, detectedLang))
        .join(detectedLang === "en" ? ", " : "، ");
      result = answerTakenSlotQuestion(result, userText, nearest, detectedLang);
    }
  }
  // A write that moved the patient's own appointment says so (2026-12-11 rounds 26 and 29). The
  // model's reply on a move turn is often just «تمام», which confirms nothing the patient can
  // check, and the context object that carried the move is not always the one the reply is built
  // from — so the calendar is the witness: if the row is not where it was at the top of the turn,
  // this turn moved it. The pair is also written back to the stored context, because the next turn
  // («أيوه») must not answer "you already have an appointment" about the row this turn moved.
  {
    const nowHeld = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
    const ctxMoved = conversation.context as { movedFrom?: string; movedTo?: string };
    const fromIso = ctxMoved.movedFrom
      ?? (heldAtTurnStart && nowHeld && nowHeld.start_at !== heldAtTurnStart ? heldAtTurnStart : undefined);
    if (fromIso) {
      const toIso = ctxMoved.movedTo ?? nowHeld?.start_at ?? fromIso;
      ctxMoved.movedFrom = fromIso;
      ctxMoved.movedTo = toIso;
      persistConversation(msg.phone, activeClinic.id, conversation);
      if (!/تغيير|نقل|moved/i.test(result.reply ?? "")) {
        const header = bookingDoneHeader({ movedFrom: fromIso, movedTo: toIso } as any, detectedLang);
        result.reply = nowHeld ? ensureConfirmationDetails(header, nowHeld, activeClinic, detectedLang) : header;
      }
    }
  }

  const wantedSlot = conversation.context.proposedSlot?.start_at ?? result.slot?.start_at;
  // A turn the engine ended with its own re-offer is not a booking claim to reconcile: the slot
  // was refused, not taken, and the patient already has the engine's answer (2026-12-10).
  // Only a reply that actually tells the patient they are booked is reconciled here (2026-12-11
  // round 26). A thread left in "done" by an earlier booking used to make every later turn count as
  // a claim, so the model's «تمام.» came back with the details of an appointment nobody wrote.
  const claimed = !conversation.lastRefusalReply && claimsBooking(result.reply, detectedLang);
  // A claim with no time attached used to skip this block entirely, so a false «حجزت بكرة الساعة
  // 9:00» stood even though nothing was written (2026-12-12 live).
  if (claimed) {
    const wanted = wantedSlot;
    const booked = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
    const matches = booked && (!wanted || booked.start_at === wanted);
    if (matches) {
      result.reply = ensureConfirmationDetails(result.reply, booked, activeClinic, detectedLang);
    } else if (wanted) {
      // The model said "booked" but the engine did not write it. If the slot is still free the
      // booking simply did not run (e.g. the patient answered "yes" without picking a time),
      // so ask for the explicit confirmation instead of telling them the time is gone.
      // The slot has to be checked as a whole slot: a bare start time never matches the template, so
      // this used to read as "the time is gone" for a time that was free (2026-12-13 live).
      const wantedFull = slotAt(String(wanted).slice(0, 10), String(wanted).slice(11, 16), activeClinic);
      if (revalidateSlot(wantedFull, activeClinic, conversation.context.doctorName ?? null)) {
        conversation.context.proposedSlot = wantedFull;
        setSession(activeClinic.id, msg.phone, conversation);
        logger.info({ phone: maskPhone(msg.phone), wanted }, "model claimed a booking the engine did not write; slot still free");
        // The model told the patient they are booked and the time really is free, so the engine writes
        // the appointment instead of contradicting the sentence it just sent (2026-12-13).
        if (conversation.context.name) {
          try {
            await commitBooking(msg.phone, conversation.context, activeClinic);
            conversation.setState("done");
            conversation.context.proposedSlot = undefined;
            (conversation.context as { offeredSlots?: unknown }).offeredSlots = undefined;
            persistConversation(msg.phone, activeClinic.id, conversation);
            const wrote = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
            if (wrote) {
              result.reply = ensureConfirmationDetails(
                bookingDoneHeader(conversation.context, detectedLang),
                wrote,
                activeClinic,
                detectedLang,
              );
              return result.reply;
            }
          } catch (err) {
            logger.warn(
              { phone: maskPhone(msg.phone), err: (err as Error)?.message },
              "a claimed booking could not be written",
            );
          }
        }
        result.reply =
          detectedLang === "en"
            ? `Nothing is booked yet. Shall I book ${dateLabel(wanted, detectedLang)} at ${formatTime12h(wanted, detectedLang)}?`
            : `لسه محصلش حجز. تحب أحجزلك ${dateLabel(wanted, detectedLang)} الساعة ${formatTime12h(wanted, detectedLang)}؟`;
        return result.reply;
      }
      // The slot really is gone (taken between the offer and the confirmation, or it failed
      // re-validation). Saying nothing would leave the patient believing they have an
      // appointment that does not exist.
      const nextSlots = listMultiDayAvailableSlots(todayInZone(activeClinic.tz), 2)
        .flatMap((d) => d.slots)
        .slice(0, 3);
      const next = nextSlots
        .map((sl) => formatTime12h(sl.start_at, detectedLang))
        .join(detectedLang === "en" ? ", " : "، ");
      deleteSession(activeClinic.id, msg.phone);
      upsertConversationState(msg.phone, { state: "welcome", context: {} }, activeClinic.id);
      logger.warn({ phone: maskPhone(msg.phone), wanted, openings: nextSlots.length }, "model claimed a booking the engine did not write");
      // An empty list must not become "the nearest open times are: ." (2026-12-10).
      if (nextSlots.length === 0) return transientReply(detectedLang);
      result.reply =
        detectedLang === "en"
          ? `Sorry, that booking didn't go through just now, so nothing was booked. The nearest open times are: ${next}. Which one suits you?`
          : `معلش، الحجز ما تمّش دلوقتي، فمفيش حجز اتسجل. أقرب مواعيد فاضية: ${next}. تحب أنهي واحد؟`;
      return result.reply;
    } else {
      // No time in the claim, and no appointment on the phone: the patient must not leave believing
      // they are booked (2026-12-12 live: a false «حجزت بكرة الصبح الساعة 9:00» with nothing written).
      const nextSlots = listMultiDayAvailableSlots(todayInZone(activeClinic.tz), 2)
        .flatMap((d) => d.slots)
        .slice(0, 3);
      const next = nextSlots
        .map((sl) => formatTime12h(sl.start_at, detectedLang))
        .join(detectedLang === "en" ? ", " : "، ");
      logger.warn({ phone: maskPhone(msg.phone) }, "model claimed a booking with no slot and none on record");
      if (nextSlots.length === 0) {
        result.reply =
          detectedLang === "en"
            ? "Nothing is booked yet. Which day would you like?"
            : "لسه محصلش حجز. تحب أحجزلك أنهي يوم؟";
        return result.reply;
      }
      result.reply =
        detectedLang === "en"
          ? `Nothing is booked yet. The nearest open times are: ${next}. Which one suits you?`
          : `لسه محصلش حجز. أقرب مواعيد فاضية: ${next}. تحب أنهي واحد؟`;
      return result.reply;
    }
  }

  if (result.patient_name && isValidPatientName(result.patient_name) && result.patient_name !== "مريض" && result.patient_name !== "Patient") {
    try {
      upsertCustomer({ phone: msg.phone, name: result.patient_name, language: detectedLang }, activeClinic.id);
    } catch {}
  }

  // A turn that told the patient a person will reply is a handoff: it is remembered in the same
  // context that gets persisted, so the next bare name does not book behind that promise
  // (2026-12-13, verifier: five "yes" gave the handoff line, then «محمود» wrote 15:30).
  if (typeof result.reply === "string" && HANDOFF_PROMISE.test(result.reply)) {
    clearHoldForHandoff(conversation.context);
    if (conversation.state === "collecting_details") conversation.setState("welcome");
  }

  // A restart must not make the patient answer twice, or lose the slot on the table (2026-12-11).
  persistConversation(msg.phone, activeClinic.id, conversation);

  // Identifiers and shapes, never the patient's words or number (review L2).
  logger.info(
    {
      phone: maskPhone(msg.phone),
      clinic_id: activeClinic.id,
      state: conversation.state,
      action: result.action,
      confidence: result.confidence,
      slot: result.slot,
      replyLength: result.reply?.length ?? 0,
    },
    "turn"
  );

  // If the last thing the patient saw was our own glitch line, an escalate now is the model
  // reacting to that failure, not a patient asking for a human. Treat it as transient: answer,
  // queue the handoff for the portal, and keep the chat with the bot (live 2026-12-10, 02:00).
  // The flag lives in the session context because the glitch line is returned before the reply is
  // appended to the transcript, so the transcript cannot be asked what the patient last saw.
  const escalateAfterGlitch =
    result.action === "escalate" && (conversation.context as { lastWasGlitch?: boolean }).lastWasGlitch === true;
  if (escalateAfterGlitch) {
    meta.silentReason = "skipped";
    logger.warn({ phone: maskPhone(msg.phone) }, "escalate right after the glitch line — kept with the bot, queued for staff");
  }

  if (result.action === "escalate" && (isTransientEscalate(result.reason) || escalateAfterGlitch)) {
    // The model call failed (429/5xx/timeout/JSON), the patient did not ask for a human.
    // Keep the chat with the bot: a free-tier rate limit must not silence the clinic.
    logger.warn({ phone: maskPhone(msg.phone), reasonLength: result.reason?.length ?? 0 }, "transient LLM failure — chat stays with the bot");
    // A provider blip must not park the chat with staff: the flow machine raises its own
    // handoff flag when the model fails, and a set flag silenced the bot on every later
    // message (live 2026-12-09: the patient got an empty reply). Clear it and keep talking.
    conversation.setHumanTakeover(false);
    setHumanTakeover(msg.phone, false, activeClinic.id);
    // Keep the session and its context: dropping them made the bot forget the doctor the
    // patient had just chosen and ask for it again (seen live with a Gemini 429).
    setSession(activeClinic.id, msg.phone, conversation);
    upsertConversationState(
      msg.phone,
      {
        state: "welcome",
        context: {
          name: conversation.context.name,
          doctorName: conversation.context.doctorName,
          history: conversation.msgs ? conversation.msgs.map((m) => ({ role: m.role, content: m.content })) : [],
        },
      },
      activeClinic.id,
    );
    // The line promises a person, and the wrapper records this message as skipped for staff
    // (recordSilentMessage, silentReason "skipped"), so one failure leaves one honest handoff and one
    // queue entry. No retry loop, no duplicate row (2026-12-12).
    result.reply = transientReply(detectedLang);
    (conversation.context as { lastWasGlitch?: boolean }).lastWasGlitch = true;
    setSession(activeClinic.id, msg.phone, conversation);
    return result.reply;
  }

  // Anything that gets past the transient branch is a real turn: the glitch line is no longer the
  // last thing the patient saw.
  (conversation.context as { lastWasGlitch?: boolean }).lastWasGlitch = false;

  if (result.action === "escalate" || conversation.state === "escalate") {
    // 1. Activate human takeover immediately in session and DB
    conversation.setHumanTakeover(true);
    setHumanTakeover(msg.phone, true, activeClinic.id);

    upsertConversationState(
      msg.phone,
      {
        state: "escalate",
        context: {
          ...conversation.context,
          name: conversation.context.name,
          doctorName: conversation.context.doctorName,
          escalateReason: result.reason || msg.msgText || "طلب موظف بشري",
          escalatedAt: new Date().toISOString(),
        },
      },
      activeClinic.id
    );

    writeAudit({
      phone: msg.phone,
      action: "escalate",
      event_source: "whatsapp",
      // Review H3: the audit log records that an escalation happened, not what the patient wrote.
      detail: { reason: result.reason ? result.reason.slice(0, 200) : null },
    });

    try {
      const cleanClinicPhone = activeClinic.phone ? activeClinic.phone.replace(/\D/g, "") : "";
      if (
        cleanClinicPhone.length >= 10 &&
        cleanClinicPhone !== "201000000000" &&
        cleanClinicPhone !== "201001234567"
      ) {
        const notifText = `🚨 *تنبيه عاجل بالعيادة — طلب تدخل بشري!*\n\n• *المريض:* ${conversation.context.name || "مريض"}\n• *الهاتف:* ${msg.phone}\n• *السبب:* ${result.reason || msg.msgText || "طلب التحدث لموظف"}\n• *الحالة:* المحادثة محولة للإشراف البشري`;
        gwFetch("/internal/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clinicId: activeClinic.id, path: "takeover_alert", phone: cleanClinicPhone, message: notifText }),
        }).catch(() => {});
      }
    } catch (err) {
      logger.warn({ err }, "escalate clinic alert dispatch skipped");
    }

    // Set polite professional handover reply if the LLM output something too brief like "هحولك لموظف"
    if (!result.reply || result.reply.trim() === "هحولك لموظف" || result.reply.trim().length < 15) {
      result.reply = detectedLang === "en"
        ? "I have transferred your conversation to our clinic staff. A team member will assist you shortly."
        : "تم تحويل محادثتك لأحد موظفي العيادة الآن، وسيتواصل معك أحد ممثلي الخدمة في أقرب وقت لمساعدتك.";
    }
  }
  // The reply is reworded by the focused writer call (2026-12-11 round 32). Only a plain reply is
  // rewritten: confirmations, refusals and handover lines keep the engine's own words, and any
  // writer failure or guard rejection keeps the decided reply, so a patient is never left silent.
  if (!recordedOfferThisTurn && result.action === "reply" && typeof result.reply === "string" && result.reply.trim()) {
    const facts = [
      `اسم العيادة: ${activeClinic.name}`,
      activeClinic.address ? `العنوان: ${activeClinic.address}` : "",
      (activeClinic.price_list ?? []).slice(0, 3).map((p2) => `${p2.service}: ${p2.price} جنيه`).join(" | "),
      conversation.context.name ? `اسم المريض: ${conversation.context.name}` : "",
      result.slot?.start_at ? `الموعد: ${formatTime12h(result.slot.start_at, detectedLang)}` : "",
    ].filter(Boolean);
    result.reply = await writePatientReply({
      draft: result.reply,
      facts,
      ctx: {
        patientText: msg.msgText ?? "",
        patientName: conversation.context.name ?? null,
        recent: (conversation.msgs ?? []).slice(-6).map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
      },
      lang: detectedLang,
    });
  }
  // A time the engine knows is taken is said out loud (2026-12-11), whatever the model chose to
  // write. Same place and shape as the name guard: deterministic, not another instruction.
  {
    const fact = (conversation.context as any).namedTimeFact as { label?: string; free?: boolean; taken?: boolean } | undefined;
    if (fact && fact.free === false && fact.taken === true && fact.label && typeof result.reply === "string") {
      result.reply = ensureTakenClause(result.reply, fact.label);
    }
    if (fact) (conversation.context as any).namedTimeFact = undefined;
  }
  // A doctor the patient never named is never refused (2026-12-13 real-model English pass): the model
  // answered "Who is the doctor there? Is she good?" with "There isn't a doctor by that name here."
  // That is the defect patch 1 fixed in Arabic; the model can produce it in either language.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnaskedDoctorRefusal(result.reply, msg.msgText ?? "", activeClinic, detectedLang);
  }
  // A doctor the patient never named is never refused (2026-12-13 real-model English pass): the model
  // answered "Who is the doctor there? Is she good?" with "There isn't a doctor by that name here."
  // That is the defect patch 1 fixed in Arabic; the model can produce it in either language.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnaskedDoctorRefusal(result.reply, msg.msgText ?? "", activeClinic, detectedLang);
  }
  // A reply may not claim an action the database does not support (2026-12-13 real-model pass):
  // "I couldn't find an active appointment to cancel" followed by "Great, I will put you down for a
  // morning slot then", and a reschedule answered "I have noted that preference for you" with
  // nothing written. Phrasing-independent: the claim is compared with what actually changed.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnbackedActionClaim(result.reply, apptBefore, snapshotAppointment(msg.phone, targetClinicId), detectedLang);
  }
  // A doctor the patient never named is never refused (2026-12-13 real-model English pass): the model
  // answered "Who is the doctor there? Is she good?" with "There isn't a doctor by that name here."
  // That is the defect patch 1 fixed in Arabic; the model can produce it in either language.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnaskedDoctorRefusal(result.reply, msg.msgText ?? "", activeClinic, detectedLang);
  }
  // A reply may not claim an action the database does not support (2026-12-13 real-model pass):
  // "I couldn't find an active appointment to cancel" followed by "Great, I will put you down for a
  // morning slot then", and a reschedule answered "I have noted that preference for you" with
  // nothing written. Phrasing-independent: the claim is compared with what actually changed.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnbackedActionClaim(result.reply, apptBefore, snapshotAppointment(msg.phone, targetClinicId), detectedLang);
  }
  // A doctor the patient never named is never refused (2026-12-13 real-model English pass): the model
  // answered "Who is the doctor there? Is she good?" with "There isn't a doctor by that name here."
  // That is the defect patch 1 fixed in Arabic; the model can produce it in either language.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnaskedDoctorRefusal(result.reply, msg.msgText ?? "", activeClinic, detectedLang);
  }
  // A reply may not claim an action the database does not support (2026-12-13 real-model pass):
  // "I couldn't find an active appointment to cancel" followed by "Great, I will put you down for a
  // morning slot then", and a reschedule answered "I have noted that preference for you" with
  // nothing written. Phrasing-independent: the claim is compared with what actually changed.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnbackedActionClaim(result.reply, apptBefore, snapshotAppointment(msg.phone, targetClinicId), detectedLang);
  }
  // A confirmed appointment is never contradicted and never re-sold (2026-12-11 live).
  {
    const booked = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
    if (booked && typeof result.reply === "string" && result.action === "reply") {
      result.reply = guardBookedThread(result.reply, msg.msgText ?? "", {
        label: apptLabel(booked),
        hhmm: String(booked.start_at).slice(11, 16),
      });
    }
  }
  // A greeting gets a greeting: no hours, no closure, no price volunteered on a bare «السلام عليكم».
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnsolicitedClinicFacts(result.reply, msg.msgText ?? "");
  }
  // No claimed history: the reply may not say «سألتك قبل كده» when nothing was asked.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripClaimedHistory(
      result.reply,
      (conversation.msgs ?? []).map((m) => ({ role: m.role as string, content: m.content })),
    );
  }
  // No booking question bolted onto a factual answer (2026-12-11, his note).
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripTrailingBookingAsk(
      result.reply,
      msg.msgText ?? "",
      result.action,
      (conversation.msgs ?? []).map((m) => ({ role: m.role as string, content: m.content })),
      // Only the flow's own state keeps a booking question alive; a booking word anywhere in the
      // thread used to be enough, which kept the salesy greeting on a bare «Hi» (2026-12-12).
      recordedOfferThisTurn || ["choosing_slot", "collecting_details", "confirming"].includes(String(conversation.state)),
    );
  }
  // A stray doctor name with a question mark is not a question (2026-12-11 adversarial pass).
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripDanglingName(
      result.reply,
      (activeClinic.doctors ?? []).map((d) => d.name),
    );
  }
  // An annoyed patient gets an answer, not a sales line (2026-12-11 adversarial pass): the model
  // chose a booking action for «انا مستني من امبارح ومحدش رد عليا» and offered an appointment.
  if (typeof result.reply === "string" && result.reply && isComplaint(msg.msgText ?? "")) {
    result.reply = stripBookingOffer(result.reply);
  }
  // The name is asked once, and only when a time is on the table (2026-12-11 adversarial pass).
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripPrematureNameAsk(result.reply, Boolean(conversation.context.proposedSlot));
  }
  // The bot never asks for a phone number it already has (2026-12-11 adversarial pass).
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripPhoneNumberAsk(result.reply);
  }
  // A price the patient never asked for is never spoken, whatever wrote it (2026-12-11).
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnaskedPrice(result.reply, msg.msgText ?? "", result.action);
  }
  // A name the patient never gave is never spoken back to them, whatever wrote it.
  if (typeof result.reply === "string" && result.reply) {
    result.reply = stripUnbackedName(result.reply, {
      patientText: msg.msgText ?? "",
      patientName: conversation.context.name ?? null,
      recent: (conversation.msgs ?? []).map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
    });
  }
  // Last, after every guard that trims trailing asks, so the question it adds survives.
  if (typeof result.reply === "string" && result.reply) {
    const afterSnap = snapshotAppointment(msg.phone, targetClinicId);
    result.reply = ensureNextStep(result.reply, detectedLang, {
      bookedThisTurn: !!afterSnap.id && (afterSnap.id !== apptBefore.id || afterSnap.count !== apptBefore.count),
    });
  }
  return result.reply;
}

/**
 * Log-safe identifier for a phone number (review L2): the last four digits, so an operator can
 * follow one conversation without the log holding a patient's number.
 */
function maskPhone(phone: string | null | undefined): string {
  const digits = String(phone ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `***${digits.slice(-4)}` : "***";
}

/**
 * Session cookie (review H1/H3, 2026-12-09): unreadable from JavaScript, HTTPS-only when the
 * request arrived over HTTPS. The portal no longer keeps a copy in localStorage, so a script that
 * runs in the page cannot lift the session.
 */
function setPortalCookie(req: express.Request, res: express.Response, token: string): void {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const isHttps = req.secure || forwarded === "https";
  res.cookie("portal_token", token, {
    path: "/",
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax",
    maxAge: 3600 * 1000,
  });
}

/**
 * Security headers (review H1). Each portal page is one inline script with inline handlers, so the
 * policy allows inline script and style; every source is still pinned to this origin plus the two
 * CDNs the pages load, and framing, plugin content, base-uri tricks and cross-origin form posts
 * are blocked outright.
 */
function applySecurityHeaders(_req: express.Request, res: express.Response, next: express.NextFunction): void {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' data: https://fonts.gstatic.com; " +
      "img-src 'self' data:; " +
      "connect-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
}

/** Build the Express app */
/**
 * The held-slot name question, in different words each time, and honest about the slot (2026-12-11
 * round 20): the old copy said «الميعاد محجوزلك» three times in a row, which reads as a booking the
 * patient does not have, and repeating it word for word is how a patient answers it with another yes.
 */
function nameReask(lang: string, attempt: number): string {
  const ar = [
    "الميعاد محجوزلك مؤقتًا، ومحتاج الاسم اللي أكتبه في الحجز. أكتب إيه؟",
    "لسه محتاج الاسم عشان أكمّل الحجز، والموعد محجوزلك مؤقتًا لحد ما تكتبه. الاسم إيه؟",
    "الاسم بس اللي ناقص والموعد مستني. لو حابب تغيّر الميعاد قولي، وأنا أظبطه.",
    "محتاج اسم حضرتك في الحجز، وبعدها أأكدلك الموعد على طول.",
  ];
  const en = [
    "The time is being held for you, and I still need the name to write on the appointment.",
    "I still need the name to complete the booking; the time stays held until I have it.",
    "Just the name is missing, and the time is waiting. If you would rather change it, tell me.",
    "I need the name for the appointment, then I will confirm the time right away.",
  ];
  const list = lang === "en" ? en : ar;
  return list[Math.min(Math.max(attempt, 0), list.length - 1)];
}

export function createApp({ inboundUploadDeadlineMs }: { inboundUploadDeadlineMs?: number } = {}): express.Express {
  const app = express();
  // One proxy hop in front (the documented nginx): without this every request looks like
  // 127.0.0.1, which collapsed the login throttle and hid HTTPS from the cookie (review M5).
  app.set("trust proxy", 1);
  app.use(applySecurityHeaders);
  const inboundLimits = createInboundLimits(undefined, inboundUploadDeadlineMs, countClinics);
  // Authenticate internal traffic before allocating a body. Only the inbound event route needs
  // the larger parser; its pre-parse gate bounds large and chunked bodies before buffering.
  app.use("/internal", requireInternalToken);
  const smallJson = express.json({ limit: "100kb" });
  const eventJson = express.json({ limit: INBOUND_BODY_LIMIT, inflate: false });
  app.use((req, res, next) => {
    if (req.method === "POST" && /^\/internal\/event\/?$/i.test(req.path)) {
      inboundLimits.beforeParse(req, res, (err) => {
        if (err) { next(err); return; }
        eventJson(req, res, (parseError) => {
          inboundLimits.finishUpload(req);
          if (!res.headersSent && !res.destroyed) next(parseError);
        });
      });
    } else {
      smallJson(req, res, next);
    }
  });
  app.use(portalAuthMiddleware);

  /**
   * Express 4 does not catch a rejected promise from an async handler (2026-12-10).
   *
   * A SQLITE_BUSY raised inside a patient turn therefore escaped the route: the request hung
   * until the gateway gave up, the rejection surfaced as an unhandled one, and Node 22 ended the
   * process — one slow writer (a retention delete, a VACUUM, an operator's sqlite3 session on the
   * shared file) took the engine down for every clinic. Registering every handler through this
   * wrapper sends a thrown error to the error middleware below instead.
   */
  const asyncRoute =
    (handler: express.RequestHandler): express.RequestHandler =>
    (req, res, next) => {
      try {
        const result = handler(req, res, next) as unknown;
        if (result && typeof (result as Promise<unknown>).then === "function") {
          (result as Promise<unknown>).catch(next);
        }
      } catch (err) {
        next(err);
      }
    };
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    const register = app[method].bind(app) as (...args: any[]) => express.Express;
    (app as any)[method] = (path: any, ...handlers: any[]) =>
      register(
        path,
        ...handlers.map((h: any) =>
          typeof h === "function" && h.length < 4 ? asyncRoute(h as express.RequestHandler) : h,
        ),
      );
  }

  /**
   * Role gate (review M4): settings, knowledge base, outbound sends and the WhatsApp pairing QR are
   * owner work. Reception keeps bookings, attendance and the inbox.
   */
  const ownerOnly = (req: express.Request, res: express.Response): boolean => {
    const role = req.portalUser?.role;
    if (role === "owner" || role === "platform_admin") return true;
    res.status(403).json({ error: "هذه العملية متاحة لمالك العيادة فقط" });
    return false;
  };

  /** Fixed-window limit for QR fetches (review H2): the pairing payload is worth brute-forcing. */
  const qrHits = new Map<string, number[]>();
  const qrRateLimited = (req: express.Request): boolean => {
    // Keyed on the session only (review N2): behind a proxy, req.ip can be spoofed with a crafted
    // X-Forwarded-For, and the route is owner-gated anyway, so an IP key adds nothing but a bypass.
    const key = `u:${req.portalUser?.userId ?? "anonymous"}`;
    const now = Date.now();
    const hits = (qrHits.get(key) || []).filter((t) => now - t < 60_000);
    hits.push(now);
    if (qrHits.size > 5000) qrHits.clear();
    qrHits.set(key, hits);
    return hits.length > 20;
  };

  app.get("/health", healthHandler);
  // Same handler on both paths: /health is the compose healthcheck, /api/health is the documented
  // public probe. The allowlist listed it but no route existed, so it answered 404 (install check).
  app.get("/api/health", healthHandler);

  /**
   * Erase a patient's conversation and messages on request (2026-12-13).
   *
   * A clinic has to be able to honour "delete my data". The conversation, its stored messages and
   * the name on the customer row go; the appointment record stays as it is, because that is the
   * clinic's own booking record rather than chat content. Owner or platform admin only, and only
   * with an explicit confirmation in the body.
   */
  app.post("/api/portal/patients/:phone/erase", (req, res) => {
    const role = req.portalUser?.role;
    if (role !== "owner" && role !== "platform_admin") {
      res.status(403).json({ error: "مسح بيانات مريض متاح لمالك العيادة فقط" });
      return;
    }
    if ((req.body as { confirm?: boolean } | undefined)?.confirm !== true) {
      res.status(400).json({ error: "مطلوب تأكيد: ابعت confirm: true" });
      return;
    }
    const clinic = getClinicById(clinicScope(req));
    if (!clinic) {
      res.status(404).json({ error: "clinic not initialized" });
      return;
    }
    const phone = String(req.params.phone ?? "").replace(/@.*$/, "");
    const ids = phoneIdForms(phone);
    const marks = ids.map(() => "?").join(", ");
    const db = getDbInstance();
    let messages = 0;
    let conversations = 0;
    db.transaction(() => {
      messages = db
        .prepare(`DELETE FROM message_log WHERE clinic_id = ? AND phone IN (${marks})`)
        .run(clinic.id, ...ids).changes;
      conversations = db
        .prepare(`DELETE FROM conversation_state WHERE clinic_id = ? AND customer_id IN (${marks})`)
        .run(clinic.id, ...ids).changes;
    })();
    const erased = markCustomerErased(phone, clinic.id);
    // The name is what identifies the patient in the clinic's own records; the row itself stays so a
    // booking and its audit trail still make sense.
    db.prepare(`UPDATE customer SET name = NULL WHERE clinic_id = ? AND phone IN (${marks})`).run(clinic.id, ...ids);
    deleteSession(clinic.id, phone);
    try {
      writeAudit({
        clinic_id: clinic.id,
        appointment_id: null,
        phone,
        action: "erasure",
        event_source: "admin",
        detail: { messages_deleted: messages, conversations_deleted: conversations, customer_erased: erased },
      });
    } catch (err) {
      logger.warn({ err, phone: maskPhone(phone) }, "erasure audit row could not be written");
    }
    logger.info({ phone: maskPhone(phone), messages, conversations, erased }, "patient data erased on request");
    res.json({ ok: true, phone, messages_deleted: messages, conversations_deleted: conversations, customer_erased: erased });
  });

  /** List active conversations */
  app.get("/api/conversations/active", (req, res) => {
    const clinic = getClinicById(clinicScope(req));
    if (!clinic) {
      res.json({ conversations: [] });
      return;
    }
    const rows = getDbInstance()
      .prepare(
        `SELECT cs.customer_id, cs.state, cs.human_takeover, cs.last_interaction_at,
                c.name
         FROM conversation_state cs
         LEFT JOIN customer c ON c.phone = cs.customer_id AND c.clinic_id = ?
         WHERE cs.clinic_id = ?
         ORDER BY cs.last_interaction_at DESC
         LIMIT 50`
      )
      .all(clinic.id, clinic.id) as Array<{
      customer_id: string;
      state: string;
      human_takeover: number;
      last_interaction_at: string;
      name: string | null;
    }>;
    res.json({
      conversations: rows.map((r) => ({
        customer_id: r.customer_id,
        state: r.state,
        human_takeover: r.human_takeover === 1,
        last_interaction_at: r.last_interaction_at,
        name: r.name,
      })),
    });
  });

  /** Get conversation message history */
  app.get("/api/conversations/:phone/messages", (req, res) => {
    const { phone } = req.params;
    const clinicId = clinicScope(req);
    const session = getSession(clinicId, phone);
    if (!session || !session.msgs) {
      res.json({ messages: [] });
      return;
    }
    res.json({
      messages: session.msgs.filter((m) => m.content && m.content.trim().length > 0),
    });
  });

  /** Get full conversation details for chat modal */
  app.get("/api/conversations/:phone", (req, res) => {
    const { phone } = req.params;
    const clinicId = clinicScope(req);
    const session = getSession(clinicId, phone);
    const persisted =
      getConversationState(phone, clinicId) ||
      getConversationState(phone.replace(/@.*$/, ""), clinicId);
    let msgs = session && session.msgs ? session.msgs.filter((m) => m.content && m.content.trim().length > 0) : [];
    if (msgs.length === 0 && persisted && (persisted.context as any)?.history) {
      msgs = (persisted.context as any).history;
    }
    res.json({
      phone,
      isHumanTakeover: !!(session?.isHumanTakeover || persisted?.human_takeover),
      state: persisted?.state || (session ? "active" : "welcome"),
      messages: msgs,
    });
  });

  /** Toggle human takeover */
  app.post("/api/conversations/:phone/takeover", (req, res) => {
    const { phone } = req.params;
    const { enable } = req.body as { enable: boolean };
    const clinic = getClinicById(clinicScope(req));
    if (!clinic) {
      res.status(404).json({ error: "clinic not initialized" });
      return;
    }
    const cleanPhone = phone.replace(/@.*$/, "");
    // Scoped to this clinic and to this exact patient: the old LIKE '<phone>%' update
    // silenced every patient whose number started with the same digits.
    setHumanTakeover(phone, !!enable, clinic.id);
    setHumanTakeover(cleanPhone, !!enable, clinic.id);

    const newState = enable ? "escalate" : "welcome";
    if (!enable) {
      deleteSession(clinic.id, phone);
    } else {
      const session = getSession(clinic.id, phone);
      if (session) session.setHumanTakeover(true);
    }
    writeAudit({
      clinic_id: clinic.id,
      phone: cleanPhone,
      action: "modify",
      event_source: "admin",
      detail: { type: enable ? "human_takeover" : "bot_resume", human_takeover: !!enable },
    });
    res.json({ ok: true, phone, human_takeover: !!enable, state: newState });
  });

  /** Export Appointments to Excel CSV (UTF-8 with BOM) */
  /**
   * A CSV cell Excel, LibreOffice and Sheets will treat as text (2026-12-11). A value that begins
   * with = + - @ or a tab is a formula to all three, so a booking named "=cmd|' /C calc'!A0" ran on
   * the owner's machine when they opened the export. The leading apostrophe keeps it a string.
   */
  const csvCell = (value: unknown): string => {
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };

  const handleExportCsv = (req: express.Request, res: express.Response) => {
    const clinic = getClinicById(clinicScope(req));
    if (!clinic) {
      res.status(404).send("Clinic not found");
      return;
    }
    const appointments = getDbInstance()
      .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC")
      .all(clinic.id) as any[];

    // CSV with UTF-8 BOM for Microsoft Excel Arabic support
    const BOM = "\uFEFF";
    const header = [
      "كود الحجز",
      "اسم المريض",
      "رقم الهاتف",
      "الطبيب / التخصص",
      "وقت الموعد",
      "الحالة",
      "تاريخ الحجز",
    ].join(",");
    const rows = appointments.map((a) =>
      [
        csvCell(a.id),
        csvCell(a.name || "مريض"),
        csvCell(a.phone),
        csvCell(a.doctor_name || clinic.doctors?.[0]?.name || "الطبيب المعالج"),
        csvCell(formatTime12h(a.start_at)),
        csvCell(a.status === "confirmed" ? "مؤكد" : "ملغي"),
        csvCell(a.created_at || ""),
      ].join(",")
    );

    const csvContent = BOM + [header, ...rows].join("\r\n");
    const filename = `appointments-${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csvContent);
  };
  app.get("/api/appointments/export.csv", handleExportCsv);
  app.get("/api/portal/appointments/export.csv", handleExportCsv);

  /** Get Clinic Settings */
  const handleGetSettings = (req: express.Request, res: express.Response) => {
    const clinic = getClinicById(clinicScope(req));
    if (!clinic) {
      res.status(404).json({ error: "clinic not found" });
      return;
    }
    res.json(clinic);
  };
  app.get("/api/clinic/settings", handleGetSettings);
  app.get("/api/portal/clinic/settings", handleGetSettings);

  /** Helper to normalize working_hours into DayKey -> [open, close][] tuples */
  function normalizeWorkingHours(input: any): WorkingHours {
    if (!input || typeof input !== "object") return {};
    const days: DayKey[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    const out: WorkingHours = {};
    for (const day of days) {
      const raw = input[day];
      if (!Array.isArray(raw) || raw.length === 0) {
        out[day] = [];
        continue;
      }
      out[day] = raw.map((item: any) => {
        if (Array.isArray(item) && item.length >= 2) {
          return [String(item[0]), String(item[1])] as [string, string];
        }
        if (item && typeof item === "object" && item.start && item.end) {
          return [String(item.start), String(item.end)] as [string, string];
        }
        return ["09:00", "22:00"] as [string, string];
      });
    }
    return out;
  }

  /** Update Clinic Settings (Doctors, Services, Price List, Working Hours, Slot Minutes) */
  const handleUpdateSettings = (req: express.Request, res: express.Response) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) {
      res.status(404).json({ error: "clinic not found" });
      return;
    }
    const {
      doctors,
      services,
      price_list,
      working_hours,
      slot_minutes,
      address,
      phone,
      name,
      holidays,
      breaks,
      min_lead_minutes,
      booking_horizon_days,
      tz,
      reminder_leads,
    } = req.body as {
      name?: string;
      phone?: string;
      address?: string;
      working_hours?: any;
      slot_minutes?: number;
      doctors?: Doctor[];
      services?: Service[];
      price_list?: PriceItem[];
      holidays?: any[];
      breaks?: any[];
      min_lead_minutes?: number;
      booking_horizon_days?: number;
      tz?: string;
      reminder_leads?: number[];
    };

    const normWorkingHours =
      working_hours !== undefined ? normalizeWorkingHours(working_hours) : clinic.working_hours;

    // Hours that end at or before they start (22:00→02:00) produce no slots at all, and the bot
    // would then tell every patient the clinic is fully booked. Reject the save with a reason.
    const DAY_LABELS: Record<string, { ar: string; en: string }> = {
      sun: { ar: "الأحد", en: "Sunday" },
      mon: { ar: "الاثنين", en: "Monday" },
      tue: { ar: "الثلاثاء", en: "Tuesday" },
      wed: { ar: "الأربعاء", en: "Wednesday" },
      thu: { ar: "الخميس", en: "Thursday" },
      fri: { ar: "الجمعة", en: "Friday" },
      sat: { ar: "السبت", en: "Saturday" },
    };
    const badHoursDay = Object.entries(normWorkingHours as Record<string, [string, string][]>).find(
      ([, ranges]) =>
        (ranges ?? []).some(
          ([open, close]) => !/^\d{2}:\d{2}$/.test(open) || !/^\d{2}:\d{2}$/.test(close) || close <= open,
        ),
    );
    if (badHoursDay) {
      const label = DAY_LABELS[badHoursDay[0]] ?? { ar: badHoursDay[0], en: badHoursDay[0] };
      res.status(400).json({
        error: `ساعات العمل مش صح يوم ${label.ar}: وقت الإغلاق لازم يكون بعد وقت الفتح (مثال 09:00 إلى 17:00). لو العيادة بتقفل بعد نص الليل، قسّم المواعيد على يومين. / Working hours are invalid on ${label.en}: the closing time must be after the opening time (e.g. 09:00 to 17:00). For hours that pass midnight, split them across two days.`,
      });
      return;
    }
    const normSlotMinutes =
      slot_minutes !== undefined ? Number(slot_minutes) || 20 : clinic.slot_minutes;

    const normHolidays = Array.isArray(holidays)
      ? holidays
          .filter((h) => h && typeof h.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(h.date))
          .map((h) => ({
            date: h.date,
            ...(h.to && /^\d{4}-\d{2}-\d{2}$/.test(h.to) ? { to: h.to } : {}),
            ...(h.reason ? { reason: String(h.reason).slice(0, 120) } : {}),
          }))
      : clinic.holidays;
    const normBreaks = Array.isArray(breaks)
      ? breaks
          .filter((b) => b && /^\d{2}:\d{2}$/.test(b.start) && /^\d{2}:\d{2}$/.test(b.end))
          .map((b) => ({
            start: b.start,
            end: b.end,
            ...(Array.isArray(b.days) && b.days.length > 0 ? { days: b.days } : {}),
          }))
      : clinic.breaks;

    const updated = updateClinic(clinic.id, {
      name: name ?? clinic.name,
      address: address ?? clinic.address,
      phone: phone ?? clinic.phone,
      working_hours: normWorkingHours,
      slot_minutes: normSlotMinutes,
      tz: tz ?? clinic.tz,
      services: services ?? clinic.services,
      doctors: doctors ?? clinic.doctors,
      price_list: price_list ?? clinic.price_list,
      holidays: normHolidays,
      breaks: normBreaks,
      ...(min_lead_minutes !== undefined
        ? { min_lead_minutes: Math.max(0, Math.min(1440, Number(min_lead_minutes) || 0)) }
        : {}),
      ...(booking_horizon_days !== undefined
        ? { booking_horizon_days: Math.max(0, Math.min(365, Number(booking_horizon_days) || 0)) }
        : {}),
      ...(Array.isArray(reminder_leads)
        ? { reminder_leads: reminder_leads.map(Number).filter((n) => Number.isFinite(n) && n > 0) }
        : {}),
    });

    if (working_hours) {
      try {
        const dayNames: Record<string, string> = {
          sat: "السبت",
          sun: "الأحد",
          mon: "الاثنين",
          tue: "الثلاثاء",
          wed: "الأربعاء",
          thu: "الخميس",
          fri: "الجمعة",
        };
        const workingDays: string[] = [];
        const offDays: string[] = [];
        let commonTime = "";

        for (const [k, name] of Object.entries(dayNames)) {
          const intervals = (normWorkingHours as any)[k] || [];
          if (intervals.length === 0) {
            offDays.push(name);
          } else {
            workingDays.push(name);
            if (!commonTime && intervals[0]) {
              const startT = Array.isArray(intervals[0]) ? intervals[0][0] : intervals[0].start;
              const endT = Array.isArray(intervals[0]) ? intervals[0][1] : intervals[0].end;
              commonTime = `من الساعة ${formatTime12h(startT)} حتى ${formatTime12h(endT)}`;
            }
          }
        }

        let summary = "";
        if (workingDays.length > 0) {
          if (offDays.length === 0) {
            summary = `العيادة تعمل طوال أيام الأسبوع ${commonTime || "يومياً"}.`;
          } else if (offDays.length === 1) {
            summary = `العيادة تعمل طوال أيام الأسبوع ما عدا ${offDays[0]} ${commonTime || ""}. (${offDays[0]} إجازة أسبوعية).`;
          } else if (workingDays.length <= 3) {
            summary = `العيادة تعمل أيام (${workingDays.join("، ")}) ${commonTime || ""}. باقي الأيام إجازة.`;
          } else {
            summary = `العيادة تعمل طوال أيام الأسبوع ما عدا (${offDays.join("، ")}) ${commonTime || ""}. (${offDays.join("، ")} إجازة أسبوعية).`;
          }
        } else {
          summary = "العيادة في إجازة حالياً.";
        }

        const existingFaq = listKnowledgeBase(clinic.id).find(
          (item) =>
            item.question_key.includes("مواعيد") || item.question_key.includes("ساعات العمل")
        );
        upsertKnowledgeBaseItem({
          id: existingFaq ? existingFaq.id : `faq-hours-${clinic.id}`,
          clinic_id: clinic.id,
          question_key: "مواعيد وساعات العمل",
          keywords: [
            "مواعيد",
            "المواعيد",
            "ساعات العمل",
            "بتفتحوا",
            "مواعيدكم",
            "شغالين",
            "متاحين",
            "العمل",
            "مفتوحين",
          ],
          answer: summary,
        });
      } catch (e) {
        logger.warn({ error: e }, "Failed to auto-sync working hours to knowledge base");
      }
    }

    if (address) {
      try {
        const existingAddr = listKnowledgeBase(clinic.id).find(
          (item) => item.question_key.includes("عنوان") || item.question_key.includes("مكان")
        );
        upsertKnowledgeBaseItem({
          id: existingAddr ? existingAddr.id : `faq-addr-${clinic.id}`,
          clinic_id: clinic.id,
          question_key: "عنوان ومكان العيادة",
          keywords: [
            "عنوان",
            "العنوان",
            "مكان",
            "المكان",
            "فين",
            "اللوكيشن",
            "موقع",
            "الموقع",
            "ازاي اجي",
            "شارع",
          ],
          answer: `عنوان العيادة: ${address}.`,
        });
      } catch (e) {
        logger.warn({ error: e }, "Failed to auto-sync address to knowledge base");
      }
    }

    if (price_list && price_list.length > 0) {
      try {
        // Only real prices go into the clinic's own answer. A blank price field saves as 0, and
        // "سعر الكشف 0 جنيه" would tell every patient the visit is free.
        const priced = price_list
          .filter((p) => p && typeof p === "object")
          .map((p) => ({
            label: String(p.service ?? (p as { name?: string }).name ?? "").trim(),
            price: Number(p.price),
            currency: p.currency ?? "EGP",
          }))
          .filter((p) => p.label && Number.isFinite(p.price) && p.price > 0);
        const existingPrice = listKnowledgeBase(clinic.id).find(
          (item) => item.question_key.includes("سعر") || item.question_key.includes("اسعار")
        );
        const currencyWord = (code: string) =>
          code === "EGP" ? "جنيه" : code === "USD" ? "دولار" : code === "SAR" ? "ريال" : code;
        const answer =
          priced.length > 0
            ? `سعر ${priced[0].label} هو ${priced[0].price} ${currencyWord(String(priced[0].currency))}. قائمة الأسعار: ${priced
                .map((p) => `${p.label}: ${p.price} ${currencyWord(String(p.currency))}`)
                .join("، ")}.`
            : "الأسعار مش مسجلة عندنا دلوقتي — اكتبلي الخدمة اللي عايز تعرف سعرها وهوصّل سؤالك لفريق العيادة وهما هيرجعوا لك هنا.";
        upsertKnowledgeBaseItem({
          id: existingPrice ? existingPrice.id : `faq-price-${clinic.id}`,
          clinic_id: clinic.id,
          question_key: "أسعار الكشف والخدمات",
          keywords: ["سعر", "السعر", "اسعار", "الاسعار", "تكلفة", "بكام", "كام", "ثمن", "كشف بكام"],
          answer,
        });
      } catch (e) {
        logger.warn({ error: e }, "Failed to auto-sync price to knowledge base");
      }
    }

    if (slot_minutes !== undefined) {
      try {
        const existingDuration = listKnowledgeBase(clinic.id).find(
          (item) => item.question_key.includes("مدة") || item.question_key.includes("وقت الكشف")
        );
        upsertKnowledgeBaseItem({
          id: existingDuration ? existingDuration.id : `faq-duration-${clinic.id}`,
          clinic_id: clinic.id,
          question_key: "مدة وقت الكشف",
          keywords: [
            "مده",
            "مدة",
            "وقت الكشف",
            "الكشف قد ايه",
            "كم دقيقة",
            "كام دقيقه",
            "كم دقيقه",
          ],
          answer: `مدة الكشف هي ${normSlotMinutes} دقيقة تقريباً لكل مريض.`,
        });
      } catch (e) {
        logger.warn({ error: e }, "Failed to auto-sync duration to knowledge base");
      }
    }

    res.json({ ok: true, clinic: updated ?? clinic });
  };
  const ownerSettings = (req: express.Request, res: express.Response) => {
    if (!ownerOnly(req, res)) return;
    return handleUpdateSettings(req, res);
  };
  app.post("/api/clinic/settings", ownerSettings);
  app.post("/api/portal/clinic/settings", ownerSettings);

  /** Clinic Admin Dashboard route */
  app.get("/dashboard", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) {
      res.status(404).send("Clinic not initialized");
      return;
    }
    const allClinics = visibleClinics(req);
    const appointments = getDbInstance()
      .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC LIMIT 100")
      .all(clinic.id) as any[];

    const resolvePortalLang = (r: express.Request, s?: express.Response): "ar" | "en" => {
      const queryLang = r.query?.lang === "en" || r.query?.lang === "ar" ? (r.query.lang as "ar" | "en") : undefined;
      const cookieHdr = r.headers?.cookie || "";
      const m = cookieHdr.match(/portal_lang=(ar|en)/);
      const cookieLang = m?.[1] as "ar" | "en" | undefined;
      const resolved = queryLang || cookieLang || "ar";
      if (queryLang && s && s.setHeader) {
        s.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
      }
      return resolved;
    };

    const lang = resolvePortalLang(req, res);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderDashboardHtml(clinic, appointments, allClinics, lang, req.portalUser?.role ?? "owner"));
  });

  /** List all clinics (tenants) */
  app.get("/api/clinics", (req, res) => {
    // The clinic list is tenant data. It used to return every tenant to anyone with a session:
    // an operator or platform admin sees all, a clinic user sees only their own.
    const role = req.portalUser?.role;
    if (hasOperatorCredential(req) || role === "platform_admin") {
      res.json({ clinics: listClinics() });
      return;
    }
    const email = String(req.portalUser?.email ?? "");
    res.json({ clinics: email ? listClinicsForUser(email) : [] });
  });

  /** Create / Onboard new clinic tenant */
  app.post("/api/clinics", (req, res) => {
    // Creating a clinic is an operator action. ALLOW_SELF_SERVE_SIGNUP=true opens it up for a
    // deployment that later adds billing and verification; the default is closed.
    if (!selfServeSignupAllowed() && !hasOperatorCredential(req)) {
      return res.status(403).json({
        error:
          "إنشاء العيادات متاح للمشغل فقط (operator credential required). Set ALLOW_SELF_SERVE_SIGNUP=true to allow self-serve signup.",
      });
    }
    const { name, phone, address, specialty, doctorName, price } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: "اسم العيادة ورقم الهاتف مطلوبان" });
    }
    try {
      const newClinic = createClinic({
        name,
        phone,
        address: address || "القاهرة، مصر",
        status: "active",
        plan: "pro",
        working_hours: {
          sat: [["09:00", "22:00"]],
          sun: [["09:00", "22:00"]],
          mon: [["09:00", "22:00"]],
          tue: [["09:00", "22:00"]],
          wed: [["09:00", "22:00"]],
          thu: [["09:00", "22:00"]],
        },
        slot_minutes: 20,
        tz: "Africa/Cairo",
        services: [{ name: specialty || "كشف واستشارة" }],
        doctors: [{ name: doctorName || `د. ${name}`, specialty: specialty || "طبيب عام" }],
        price_list: [{ service: "كشف عام", price: Number(price) || 450, currency: "EGP" }],
      });
      res.json({ ok: true, clinic: newClinic });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || "فشل في تسجيل العيادة" });
    }
  });

  /** Send direct WhatsApp message from receptionist */
  app.post("/api/conversations/:phone/send", async (req, res) => {
    if (!ownerOnly(req, res)) return;
    const { phone } = req.params;
    const { message } = req.body as { message: string };
    if (!message || !message.trim()) return res.status(400).json({ error: "الرسالة فارغة" });

    try {
      const clinicId = clinicScope(req);
      if (!clinicId) return res.status(403).json({ error: "clinic required" });
      const delivery = await gwFetch("/internal/send", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinicId, path: "staff", phone, message }),
      });
      if (!delivery.ok) return res.status(delivery.status === 403 ? 403 : 502)
        .json({ error: delivery.status === 403 ? "outbound_window_closed" : "send_failed" });

      setHumanTakeover(phone, true, clinicScope(req));
      const session = getSession(clinicScope(req), phone);
      if (session) {
        session.setHumanTakeover(true);
        session.msgs.push({ role: "assistant", content: message });
      }
      res.json({ ok: true, phone, message });
    } catch {
      res.status(500).json({ error: "فشل في إرسال الرسالة إلى واتساب" });
    }
  });

  // ============================================================================
  // Modern Multi-Tenant Clinic SaaS Portal API Endpoints
  // ============================================================================

  /** One patient's record: who they are, their bookings, and their chat state. */
  app.get("/api/portal/patients/:phone", (req, res) => {
    const clinicId = clinicScope(req);
    // Keep the id as the dashboard or WhatsApp wrote it (2026-12-11). Stripping the suffix first
    // is what made a patient whose rows were keyed `@c.us` (or `@lid`) show no name, no bookings
    // and no conversation: every lookup below searched for the bare number and found nothing.
    const rawId = decodeURIComponent(String(req.params.phone));
    const ids = phoneIdForms(rawId);
    const placeholders = ids.map(() => "?").join(", ");
    const db = getDbInstance();
    const customer = getCustomerAnyForm(rawId, clinicId);
    const state = getConversationState(rawId, clinicId);
    const appointments = db
      .prepare(
        `SELECT id, name, phone, doctor_name, start_at, end_at, status, source, attendance_status, created_at
         FROM appointment WHERE clinic_id = ? AND phone IN (${placeholders})
         ORDER BY start_at DESC LIMIT 100`,
      )
      .all(clinicId, ...ids);
    const history = (state?.context as { history?: unknown[] } | undefined)?.history ?? [];
    res.json({
      patient: {
        phone: phoneKey(rawId),
        raw_id: rawId,
        hidden_number: isLidId(rawId),
        name: customer?.name ?? null,
        language: customer?.language ?? null,
        created_at: customer?.created_at ?? null,
      },
      appointments,
      conversation: {
        state: state?.state ?? null,
        takeover: !!state?.human_takeover,
        last_interaction_at: state?.last_interaction_at ?? null,
        messages: Array.isArray(history) ? history.length : 0,
      },
    });
  });

  /** Free slots for one day, so staff move a booking instead of guessing a time. */
  app.get("/api/portal/appointments/:id/slots", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "clinic not found" });
    const appt = getDbInstance()
      .prepare("SELECT * FROM appointment WHERE id = ? AND clinic_id = ?")
      .get(String(req.params.id), clinicId) as { doctor_name?: string | null } | undefined;
    if (!appt) return res.status(404).json({ error: "الموعد غير موجود" });
    const day = String(req.query.date ?? "").trim() || todayInZone(clinic.tz);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "تاريخ غير صحيح" });
    const slots = listAvailableSlots(day, clinic, appt.doctor_name ?? null);
    res.json({ date: day, slots });
  });

  /** Move a booking from the dashboard, under the same rules the bot follows. */
  app.post("/api/portal/appointments/:id/reschedule", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "clinic not found" });
    const id = String(req.params.id);
    const rawStart = String(req.body?.start_at ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(rawStart)) {
      return res.status(400).json({ error: "وقت غير صحيح" });
    }
    // Slots in the clinic grid carry seconds ("09:20:00"); a plain "09:20" is the same slot.
    const startAt = rawStart.length === 16 ? `${rawStart}:00` : rawStart;
    const existing = getDbInstance()
      .prepare("SELECT * FROM appointment WHERE id = ? AND clinic_id = ?")
      .get(id, clinicId) as { doctor_name?: string | null; phone?: string } | undefined;
    if (!existing) return res.status(404).json({ error: "الموعد غير موجود" });
    const minutes = clinic.slot_minutes || 20;
    const endDate = new Date(`${startAt}Z`);
    if (Number.isNaN(endDate.getTime())) {
      return res.status(400).json({ error: "وقت غير صحيح" });
    }
    endDate.setUTCMinutes(endDate.getUTCMinutes() + minutes);
    const endAt = endDate.toISOString().slice(0, 19);
    const slot = { start_at: startAt, end_at: endAt };
    if (!revalidateSlot(slot, clinic, existing.doctor_name ?? null)) {
      return res.status(409).json({ error: "الوقت ده مش متاح في جدول العيادة" });
    }
    try {
      const appointment = rescheduleAppointmentById(id, startAt, endAt, clinic);
      writeAudit({
        clinic_id: clinicId,
        appointment_id: id,
        phone: existing.phone ?? "",
        action: "modify",
        event_source: "admin",
        detail: { rescheduled_to: slot },
      });
      res.json({ ok: true, appointment });
    } catch (err) {
      if (err instanceof AppointmentConflictError) {
        return res.status(409).json({ error: "الوقت محجوز لمريض تاني" });
      }
      logger.error({ err, id }, "portal reschedule failed");
      res.status(500).json({ error: "تعذر تعديل الموعد" });
    }
  });

  /** One search box for patients and bookings, clinic-scoped. */
  app.get("/api/portal/search", (req, res) => {
    const clinicId = clinicScope(req);
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) return res.json({ query: q, patients: [], appointments: [] });
    const like = `%${q}%`;
    const db = getDbInstance();
    const patients = db
      .prepare(
        `SELECT phone, name, language FROM customer
         WHERE clinic_id = ? AND (name LIKE ? OR phone LIKE ?) ORDER BY name LIMIT 15`,
      )
      .all(clinicId, like, like);
    const appointments = db
      .prepare(
        `SELECT id, name, phone, doctor_name, start_at, status FROM appointment
         WHERE clinic_id = ? AND (name LIKE ? OR phone LIKE ?)
         ORDER BY start_at DESC LIMIT 15`,
      )
      .all(clinicId, like, like);
    res.json({ query: q, patients, appointments });
  });

  /** Notifications: bookings, and any patient message the bot did not answer. */
  app.get("/api/portal/notifications", (req, res) => {
    const clinicId = clinicScope(req);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const msgs = messageStats(clinicId, since);
    const skipped24h = getDbInstance()
      .prepare(
        `SELECT COUNT(*) AS n FROM notification
         WHERE clinic_id = ? AND kind = 'skipped' AND created_at >= ?`,
      )
      .get(clinicId, since) as { n: number };
    res.json({
      notifications: listNotifications(clinicId, { limit: 50 }),
      unseen: unseenCounts(clinicId),
      stats: {
        inbound_24h: msgs.inbound,
        outbound_24h: msgs.outbound,
        skipped_24h: skipped24h?.n ?? 0,
      },
    });
  });

  app.post("/api/portal/notifications/seen", (req, res) => {
    const raw = Array.isArray(req.body?.ids) ? req.body.ids : undefined;
    const ids = raw
      ? (raw.map((v: unknown) => Number(v)).filter((v: number) => Number.isFinite(v)) as number[])
      : undefined;
    res.json({ ok: true, marked: markNotificationsSeen(clinicScope(req), ids) });
  });

  /**
   * Handover queue: one row per patient waiting on a human, with their own message, the
   * last thing the bot said, the action needed, and the WhatsApp 24-hour window left.
   */
  app.get("/api/portal/handover", (req, res) => {
    const clinicId = clinicScope(req);
    const db = getDbInstance();
    const now = Date.now();
    const rows = db
      .prepare(
        `SELECT phone, kind, message, created_at FROM notification
         WHERE clinic_id = ? AND seen_at IS NULL AND kind IN ('takeover', 'skipped', 'price_question')
         ORDER BY created_at DESC LIMIT 200`,
      )
      .all(clinicId) as Array<{
      phone: string | null;
      kind: string;
      message: string | null;
      created_at: string;
    }>;

    const byPhone = new Map<
      string,
      { phone: string; kinds: Set<string>; message: string | null; at: string }
    >();
    for (const r of rows) {
      if (!r.phone) continue;
      const existing = byPhone.get(r.phone);
      if (existing) {
        existing.kinds.add(r.kind);
        continue;
      }
      byPhone.set(r.phone, {
        phone: r.phone,
        kinds: new Set([r.kind]),
        message: r.message,
        at: r.created_at,
      });
    }

    const queue = [...byPhone.values()].slice(0, 30).map((item) => {
      const state = getConversationState(item.phone, clinicId);
      const history = ((state?.context as { history?: Array<{ role: string; content: string }> })
        ?.history ?? []) as Array<{ role: string; content: string }>;
      const lastPatient =
        item.message ||
        [...history].reverse().find((m) => m.role === "user")?.content ||
        null;
      const lastBot = [...history].reverse().find((m) => m.role === "assistant")?.content ?? null;
      const lastInboundAt = state?.last_interaction_at || item.at;
      const expiresAt = new Date(new Date(lastInboundAt).getTime() + 24 * 60 * 60 * 1000);
      const customer = getCustomerByPhone(item.phone, clinicId);
      return {
        phone: item.phone,
        name: customer?.name ?? null,
        patient_message: lastPatient,
        bot_reply: lastBot,
        needs: item.kinds.has("takeover") ? "reply" : "retry",
        takeover: !!state?.human_takeover,
        last_inbound_at: lastInboundAt,
        window_expires_at: expiresAt.toISOString(),
        minutes_left: Math.round((expiresAt.getTime() - now) / 60000),
      };
    });

    res.json({ queue, unseen: unseenCounts(clinicId) });
  });

  /** Portal Overview Stats */
  app.get("/api/portal/overview", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "Clinic not found" });

    const db = getDbInstance();
    const today = todayInZone(clinic.tz);
    const appointments = db
      .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC")
      .all(clinic.id) as any[];
    const todayAppts = appointments.filter((a) => a.start_at && a.start_at.startsWith(today));
    const confirmedToday = todayAppts.filter((a) => a.status === "confirmed").length;
    const cancelledToday = todayAppts.filter((a) => a.status === "cancelled").length;
    const totalConfirmed = appointments.filter((a) => a.status === "confirmed").length;
    const totalRevenue = totalConfirmed * (clinic.price_list?.[0]?.price || 450);

    const conversations = db
      .prepare("SELECT * FROM conversation_state WHERE clinic_id = ?")
      .all(clinic.id) as any[];
    const activeConversations = conversations.length;
    const needsAttention = conversations.filter(
      (c) => c.human_takeover === 1 || c.state === "escalate"
    ).length;
    const aiBookedCount = appointments.filter(
      (a) => a.source === "whatsapp" && a.status === "confirmed"
    ).length;
    const aiRate = totalConfirmed > 0 ? Math.round((aiBookedCount / totalConfirmed) * 100) : 0;

    // Turns the engine could not serve, from the journal beside the database (2026-12-10). A
    // message lost to a locked database has no row anywhere else, so this is where staff and an
    // operator see it.
    const allSkipped = readSkippedTurns(200);
    const clinicSkipped = allSkipped.filter((turn) => turn.clinic_id === clinic.id);

    res.json({
      clinic: {
        id: clinic.id,
        name: clinic.name,
        phone: clinic.phone,
        address: clinic.address,
        slug: clinic.slug,
        plan: clinic.plan || "Pro",
        doctors: clinic.doctors || [],
        price_list: clinic.price_list || [],
        working_hours: clinic.working_hours || {},
      },
      skipped_turns: {
        count: clinicSkipped.length,
        recent: clinicSkipped.slice(-5),
      },
      checklist: {
        profile: Boolean(clinic.name?.trim() && clinic.address?.trim() && clinic.phone?.trim()),
        hours: Object.values(clinic.working_hours || {}).some(
          (d) => Array.isArray(d) && d.length > 0,
        ),
        doctors: (clinic.doctors || []).length > 0,
        services: (clinic.services || []).length > 0,
        faq: listKnowledgeBase(clinic.id).length > 0,
        team: listUsersByClinic(clinic.id).length > 1,
        whatsapp: listWhatsAppAccounts(clinic.id).length > 0,
      },
      stats: {
        todayCount: todayAppts.length,
        todayConfirmed: confirmedToday,
        todayCancelled: cancelledToday,
        totalConfirmed,
        totalRevenue,
        activeConversations,
        needsAttention,
        aiAutomationRate: aiRate,
      },
      recentAppointments: appointments.slice(0, 10),
    });
  });

  /** Portal Appointments Query with Filters */
  app.get("/api/portal/appointments", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "Clinic not found" });

    const db = getDbInstance();
    const doctor = req.query.doctor ? String(req.query.doctor) : null;
    const date = req.query.date ? String(req.query.date) : null;
    const status = req.query.status ? String(req.query.status) : null;

    let sql = "SELECT * FROM appointment WHERE clinic_id = ?";
    const params: any[] = [clinic.id];
    if (doctor && doctor !== "all") {
      sql += " AND doctor_name = ?";
      params.push(doctor);
    }
    if (date) {
      sql += " AND start_at LIKE ?";
      params.push(`${date}%`);
    }
    if (status && status !== "all") {
      sql += " AND status = ?";
      params.push(status);
    }
    sql += " ORDER BY start_at DESC LIMIT 200";

    const appointments = db.prepare(sql).all(...params) as any[];
    res.json({ appointments });
  });

  /** Portal Manual Appointment Creation (Receptionist Walk-in) */
  app.post("/api/portal/appointments/manual", (req, res) => {
    const { name, phone, doctor_name, start_at, reason } = req.body;
    // The clinic comes from the session. It used to come from the request body, so any signed-in
    // portal user could book a patient into another clinic (or into clinic 1 by leaving it out).
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "Clinic not found" });

    if (!name || !phone || !start_at) {
      return res.status(400).json({ error: "الحقول الإلزامية ناقصة: الاسم ورقم الهاتف والموعد" });
    }

    // The doctor the booking names, resolved once: the name is what the clinic reads, the id is
    // what the overlap check uses (2026-12-11).
    const bookingDoctor = doctor_name || clinic.doctors?.[0]?.name || DEFAULT_DOCTOR_AR;
    const slotMinutes = clinic.slot_minutes || 20;
    // Wall-clock arithmetic, never the process clock (2026-12-11). `new Date(start_at)` parses a
    // naive string in the process timezone, so on a box with TZ=Africa/Cairo (the obvious thing an
    // installer sets in Egypt) every manual booking was stored with end_at two hours BEFORE
    // start_at. A row whose end precedes its start matches no overlap test, which silently turned
    // the double-booking check off on this route and drew a negative appointment. Parsing the
    // naive string as UTC and adding the slot keeps start and end in the same wall clock, whatever
    // TZ the process runs in - the same shape the reschedule route already uses.
    const naiveStart = start_at.length === 16 ? `${start_at}:00` : start_at;
    const endDate = new Date(`${naiveStart}Z`);
    let end_at = start_at;
    if (!Number.isNaN(endDate.getTime())) {
      endDate.setUTCMinutes(endDate.getUTCMinutes() + slotMinutes);
      end_at = endDate.toISOString().slice(0, 19);
    }

    try {
      const appt = createAppointment({
        clinic_id: clinic.id,
        name,
        phone,
        // One placeholder for both booking paths (2026-12-11): the WhatsApp path wrote
        // "طبيب العيادة" and this route wrote "د. الكشف العام", so neither could see the other's
        // appointments in the conflict check.
        doctor_name: bookingDoctor,
        doctor_id: doctorIdFor(clinic.doctors, bookingDoctor),
        reason: reason || "كشف بالعيادة",
        start_at,
        end_at,
        status: "confirmed",
        source: "manual",
      });
      try {
        createRemindersForAppointment(appt.id, appt.start_at, clinic);
      } catch (e) {
        logger.warn({ err: e, id: appt.id }, "could not schedule reminders for manual appt");
      }
      res.json({ ok: true, appointment: appt });
    } catch (err: any) {
      res.status(409).json({ error: err?.message || "تضارب في وقت الموعد المحجوز" });
    }
  });

  /** Portal Reminders List (Inspection & Verification) */
  app.get("/api/portal/reminders", (req, res) => {
    const clinicId = clinicScope(req);
    const appointmentId = req.query.appointment_id as string;
    const db = getDbInstance();
    let rows;
    if (appointmentId) {
      // Scoped to the caller's clinic: an appointment id alone used to return another clinic's
      // reminder rows, phone numbers included.
      rows = db
        .prepare("SELECT * FROM reminder WHERE appointment_id = ? AND clinic_id = ? ORDER BY scheduled_for ASC")
        .all(appointmentId, clinicId);
    } else {
      rows = db
        .prepare("SELECT * FROM reminder WHERE clinic_id = ? ORDER BY scheduled_for DESC LIMIT 50")
        .all(clinicId);
    }
    res.json({ ok: true, clinic_id: clinicId, reminders: rows });
  });

  /** Portal Update Appointment Status or Attendance */
  app.patch("/api/portal/appointments/:id/status", (req, res) => {
    const { id } = req.params;
    // Scoped to the caller's clinic: without it any signed-in clinic could cancel or confirm
    // another clinic's appointment by id (found in the tenant rotation pass).
    const clinicId = clinicScope(req);
    const { status, attendance_status, notes } = req.body as {
      status?: string;
      attendance_status?: string;
      notes?: string;
    };
    const db = getDbInstance();
    const now = new Date().toISOString();

    if (attendance_status) {
      const updated = updateAppointmentAttendance(id, attendance_status as any, notes, clinicId);
      if (!updated) return res.status(404).json({ error: "الموعد غير موجود" });
      writeAudit({
        appointment_id: id,
        clinic_id: updated.clinic_id,
        phone: updated.phone,
        action: "attendance_update",
        event_source: "admin",
        detail: { attendance_status, notes, updated_at: now },
      });
      return res.json({ ok: true, id, appointment: updated });
    }

    if (status) {
      if (!["pending", "confirmed", "cancelled"].includes(status)) {
        return res.status(400).json({ error: "حالة الموعد غير صالحة" });
      }
      const info = db
        .prepare("UPDATE appointment SET status = ?, updated_at = ? WHERE id = ? AND clinic_id = ?")
        .run(status, now, id, clinicId);
      if (info.changes === 0) return res.status(404).json({ error: "الموعد غير موجود" });
      if (status === "cancelled") {
        cancelRemindersForAppointment(id);
      }
      return res.json({ ok: true, id, status });
    }

    res.status(400).json({ error: "يجب تحديد status أو attendance_status" });
  });

  /** Dedicated Portal Attendance Update */
  app.patch("/api/portal/appointments/:id/attendance", (req, res) => {
    const { id } = req.params;
    const { attendance_status, notes } = req.body as { attendance_status: string; notes?: string };
    if (
      !["scheduled", "arrived", "in_consultation", "completed", "no_show"].includes(
        attendance_status
      )
    ) {
      return res.status(400).json({ error: "حالة الحضور غير صالحة" });
    }
    const updated = updateAppointmentAttendance(id, attendance_status as any, notes, clinicScope(req));
    if (!updated) return res.status(404).json({ error: "الموعد غير موجود" });
    writeAudit({
      appointment_id: id,
      clinic_id: updated.clinic_id,
      phone: updated.phone,
      action: "attendance_update",
      event_source: "admin",
      detail: { attendance_status, notes, updated_at: new Date().toISOString() },
    });
    res.json({ ok: true, id, appointment: updated });
  });

  /** Call Next Patient in Queue ("عشان نشوف العميل الي بعده") */
  app.post("/api/portal/appointments/call-next", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "Clinic not found" });

    const db = getDbInstance();
    const now = new Date().toISOString();
    const tz = clinic.tz || "Africa/Cairo";
    const todayStr = todayInZone(tz);

    // If there is currently a patient in consultation, mark them as completed
    const finishCurrent = req.body.finish_current !== false;
    if (finishCurrent) {
      db.prepare(
        `
        UPDATE appointment
        SET attendance_status = 'completed', completed_at = ?, updated_at = ?
        WHERE clinic_id = ? AND attendance_status = 'in_consultation'
      `
      ).run(now, now, clinic.id);
    }

    // 1st Priority: Patient who already arrived and is in waiting room
    let nextAppt = db
      .prepare(
        `
      SELECT * FROM appointment
      WHERE clinic_id = ? AND start_at LIKE ? AND attendance_status = 'arrived' AND status = 'confirmed'
      ORDER BY start_at ASC LIMIT 1
    `
      )
      .get(clinic.id, `${todayStr}%`) as any;

    // 2nd Priority: Next scheduled patient for today
    if (!nextAppt) {
      nextAppt = db
        .prepare(
          `
        SELECT * FROM appointment
        WHERE clinic_id = ? AND start_at LIKE ? AND (attendance_status = 'scheduled' OR attendance_status IS NULL) AND status = 'confirmed'
        ORDER BY start_at ASC LIMIT 1
      `
        )
        .get(clinic.id, `${todayStr}%`) as any;
    }

    if (!nextAppt) {
      return res.json({ ok: false, message: "لا يوجد مرضى بالانتظار أو مجدولين اليوم" });
    }

    // Set next patient to in_consultation
    updateAppointmentAttendance(nextAppt.id, "in_consultation");
    writeAudit({
      appointment_id: nextAppt.id,
      clinic_id: clinic.id,
      phone: nextAppt.phone,
      action: "call_next_patient",
      event_source: "admin",
      detail: { patient_name: nextAppt.name, slot: nextAppt.start_at, time: now },
    });

    res.json({ ok: true, called: nextAppt });
  });

  /** Portal Overview Stats (Tenant-Isolated) */
  /** Portal Appointments List (Tenant-Isolated) */
  app.get("/api/portal/appointments", (req, res) => {
    const clinicId = clinicScope(req);
    const db = getDbInstance();
    const appointments = db
      .prepare(
        `
      SELECT id, clinic_id, phone, name, reason, doctor_name, start_at, end_at, status, source, created_at, updated_at
      FROM appointment
      WHERE clinic_id = ?
      ORDER BY start_at DESC
    `
      )
      .all(clinicId);
    res.json({ ok: true, clinic_id: clinicId, appointments });
  });

  /** Portal Doctors and Services (Tenant-Isolated) */
  app.get("/api/portal/doctors-services", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "Clinic not found" });
    res.json({
      ok: true,
      clinic_id: clinic.id,
      clinic_name: clinic.name,
      doctors: clinic.doctors || [],
      services: clinic.services || [],
      price_list: clinic.price_list || [],
      working_hours: clinic.working_hours,
    });
  });

  /** Standalone Login & Signup Pages */
  app.get(["/login", "/signup"], (req, res) => {
    const queryLang = req.query?.lang === "en" || req.query?.lang === "ar" ? (req.query.lang as "ar" | "en") : undefined;
    const cookieHeader = req.headers.cookie || "";
    const match = cookieHeader.match(/portal_lang=(ar|en)/);
    const lang = queryLang || (match?.[1] as "ar" | "en") || "ar";
    if (queryLang) {
      res.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
    }
    // A fresh install has no operator account yet, and the signup API already accepts the first
    // one with the flag off. Hiding the form here left a buyer with a page that says "ask your
    // operator" when no operator exists.
    res.type("html").send(
      renderLoginPageHtml(lang, { signupAllowed: selfServeSignupAllowed() || !hasAnyUser() }),
    );
  });

  /** Clinic Workspace Selector (Multi-Clinic & Onboarding) */
  app.get("/select-clinic", (req, res) => {
    // The clinic list belongs to the signed-in user. It used to be rendered from ?email=, so
    // anyone could enumerate another account's clinics by guessing an address.
    const rawToken = extractToken(req);
    const payload = req.portalUser || (rawToken ? verifyPortalToken(rawToken) : null);
    const asked = (req.query.email as string) || "";
    if (!payload?.email) {
      return res.redirect("/login");
    }
    if (asked && asked.toLowerCase() !== String(payload.email).toLowerCase()) {
      return res.redirect("/login");
    }
    const email = String(payload.email);
    const userClinics = listClinicsForUser(email);
    const queryLang = req.query?.lang === "en" || req.query?.lang === "ar" ? (req.query.lang as "ar" | "en") : undefined;
    const cookieHeader = req.headers.cookie || "";
    const match = cookieHeader.match(/portal_lang=(ar|en)/);
    const lang = queryLang || (match?.[1] as "ar" | "en") || "ar";
    if (queryLang) {
      res.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
    }
    res.type("html").send(renderSelectClinicPageHtml(userClinics, email));
  });

  /** User Clinics Listing (Tenant-Isolated API) */
  app.get("/api/portal/user/clinics", (req, res) => {
    const asked = (req.query.email as string) || "";
    const email = String(req.portalUser?.email ?? "");
    if (!email) {
      return res.status(401).json({ error: "مطلوب تسجيل الدخول" });
    }
    if (asked && asked.toLowerCase() !== email.toLowerCase()) {
      return res.status(403).json({ error: "غير مصرح بعرض عيادات حساب آخر" });
    }
    const clinics = listClinicsForUser(email);
    res.json({ ok: true, email, clinics });
  });

  /** Portal UI Pages Routing (/portal/overview, /portal/appointments, etc.) */
  app.get(
    [
      "/portal",
      "/portal/overview",
      "/portal/appointments",
      "/portal/inbox",
      "/portal/doctors-services",
      "/portal/knowledge-base",
      "/portal/channels",
      "/portal/analytics",
    ],
    (req, res) => {
      const clinicId = clinicScope(req);
      const clinic = getClinicById(clinicId);
      if (!clinic) return res.status(404).send("Clinic not found");
      const allClinics = visibleClinics(req);
      try {
        sweepOverdueAppointments(clinic.id);
      } catch (err) {
        logger.warn({ err, clinic_id: clinic.id }, "overdue no-show sweep failed");
      }
      const appointments = listAppointments({ clinicId: clinic.id });
      const queryLang = req.query?.lang === "en" || req.query?.lang === "ar" ? (req.query.lang as "ar" | "en") : undefined;
      const cookieHeader = req.headers.cookie || "";
      const match = cookieHeader.match(/portal_lang=(ar|en)/);
      const lang = queryLang || (match?.[1] as "ar" | "en") || "ar";
      if (queryLang) {
        res.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
      }
      const html = renderDashboardHtml(clinic, appointments, allClinics, lang, req.portalUser?.role ?? "owner");
      res.type("html").send(html);
    }
  );

  /** Portal Knowledge Base List */
  app.get("/api/portal/users", (req, res) => {
    if (!ownerOnly(req, res)) return;
    const users = listUsersByClinic(clinicScope(req)).map((u) => ({
      id: u.id,
      email: u.email,
      role: u.role,
      active: u.active,
      created_at: u.created_at,
    }));
    res.json({ users });
  });

  app.post("/api/portal/users", (req, res) => {
    if (!ownerOnly(req, res)) return;
    const email = String(req.body?.email ?? "").trim();
    const password = String(req.body?.password ?? "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      res.status(400).json({ error: "بريد إلكتروني غير صحيح" });
      return;
    }
    if (password.length < 10) {
      res.status(400).json({ error: "كلمة المرور 6 أحرف على الأقل" });
      return;
    }
    try {
      const user = createUser({
        clinic_id: clinicScope(req),
        email,
        password,
        role: "receptionist",
      });
      res.json({ ok: true, user });
    } catch (err) {
      const message = String((err as Error)?.message ?? "");
      if (/unique|constraint/i.test(message)) {
        res.status(409).json({ error: "البريد الإلكتروني مستخدم بالفعل" });
        return;
      }
      res.status(500).json({ error: "تعذر إنشاء الحساب" });
    }
  });

  app.patch("/api/portal/users/:id", (req, res) => {
    if (!ownerOnly(req, res)) return;
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: "حساب غير صحيح" });
      return;
    }
    const clinicId = clinicScope(req);
    const target = listUsersByClinic(clinicId).find((u) => u.id === id);
    if (!target) {
      res.status(404).json({ error: "الحساب غير موجود" });
      return;
    }
    if (target.role !== "receptionist") {
      res.status(400).json({ error: "لا يمكن تعديل حساب المالك" });
      return;
    }
    if (id === req.portalUser?.userId) {
      res.status(400).json({ error: "لا يمكنك تعطيل حسابك الشخصي" });
      return;
    }
    res.json({ ok: setUserActive(id, clinicId, Boolean(req.body?.active)) });
  });

  app.get("/api/portal/knowledge-base", (req, res) => {
    const clinicId = clinicScope(req);
    const items = listKnowledgeBase(clinicId);
    res.json({ items });
  });

  /** Portal Knowledge Base Upsert Item */
  app.post("/api/portal/knowledge-base", (req, res) => {
    if (!ownerOnly(req, res)) return;
    const clinicId = clinicScope(req);
    const { id, question_key, keywords } = req.body;
    const answer = req.body.answer ?? req.body.answer_text;
    if (!question_key || !answer) {
      return res.status(400).json({ error: "العنوان والإجابة مطلوبان" });
    }
    let item;
    try {
      item = upsertKnowledgeBaseItem({
        id,
        clinic_id: clinicId,
        question_key,
        keywords: keywords || [],
        answer,
      });
    } catch (err: any) {
      // An id that belongs to another clinic: refuse rather than overwrite their answer.
      return res.status(404).json({ error: err?.message || "العنصر غير موجود" });
    }
    res.json({ ok: true, item });
  });

  /** Portal Knowledge Base Delete Item */
  app.delete("/api/portal/knowledge-base/:id", (req, res) => {
    if (!ownerOnly(req, res)) return;
    const clinicId = clinicScope(req);
    const { id } = req.params;
    const success = deleteKnowledgeBaseItem(id, clinicId);
    res.json({ ok: success });
  });

  /** Portal Live Inbox List */
  /**
   * Today's usage for the signed-in clinic (2026-12-09): turns, provider tokens and what they cost
   * at the price in MODEL-ECONOMICS.md. Owner and receptionist both see it; it is the clinic's own
   * spend, and an owner setting a subscription price needs it in front of them, not in a log.
   */
  app.get("/api/portal/usage", (req, res) => {
    const clinicId = clinicScope(req);
    const usage = getUsageToday(clinicId);
    // 120b list price, per million tokens (Groq). Re-measure before quoting a clinic a price.
    const promptCost = (usage.prompt_tokens / 1_000_000) * 0.33;
    const completionCost = (usage.completion_tokens / 1_000_000) * 0.71;
    res.json({
      day: usage.day,
      turns: usage.turns,
      requests: usage.requests,
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      estimated_cost_usd: Number((promptCost + completionCost).toFixed(4)),
    });
  });

  app.get("/api/portal/inbox", (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "Clinic not found" });

    const db = getDbInstance();
    const rows = db
      .prepare(
        `SELECT cs.customer_id, cs.state, cs.human_takeover, cs.last_interaction_at,
              COALESCE(
                c.name,
                (SELECT a.name FROM appointment a WHERE phone_key(a.phone) = phone_key(cs.customer_id) AND a.clinic_id = ? AND a.name != ? ORDER BY a.created_at DESC LIMIT 1),
                json_extract(cs.context, ?)
              ) AS resolved_name,
              c.phone
       FROM conversation_state cs
       -- Any id form (2026-12-11): the customer row and the state row can be written under bare
       -- digits, @c.us, @s.whatsapp.net or @lid, and an exact join showed such a patient as
       -- unregistered even when both rows existed.
       LEFT JOIN customer c ON phone_key(c.phone) = phone_key(cs.customer_id) AND c.clinic_id = ?
       WHERE cs.clinic_id = ?
         AND cs.customer_id NOT LIKE 'user_esc_%'
         AND cs.customer_id NOT LIKE 'patient_en_%'
       ORDER BY (CASE WHEN cs.human_takeover = 1 OR cs.state = 'escalate' THEN 1 ELSE 0 END) DESC, cs.last_interaction_at DESC
       LIMIT 100`
      )
      .all(clinic.id, "مريض", "$.name", clinic.id, clinic.id) as any[];

    const conversations = rows.map((r) => {
      const session = getSession(clinic.id, r.customer_id);
      // A conversation with no in-memory session still has its stored history (2026-12-13): the list
      // showed the placeholder «محادثة عبر واتساب» while the handover queue showed the patient's own
      // words for the same chat, which is exactly the sort of small wrongness that makes a
      // receptionist stop trusting the screen.
      const storedHistory = (() => {
        const st = getConversationStateAnyForm(r.customer_id, clinic.id);
        const hist = (st?.context as { history?: Array<{ role: string; content: string }> } | undefined)?.history;
        return [...(hist ?? [])].reverse().find((m) => (m?.content ?? "").trim().length > 0)?.content ?? null;
      })();
      const lastMsg = session?.msgs?.slice(-1)[0]?.content || storedHistory || "محادثة عبر واتساب";
      const resolvedName = session?.context?.name || r.resolved_name;
      const needsHuman = r.human_takeover === 1 || r.state === "escalate";
      return {
        // A lid is a hidden number: keep the whole id (that is what a reply or a hand-back is
        // addressed to) and say so, instead of showing digits that cannot be dialled.
        phone: isLidId(r.customer_id) ? r.customer_id : String(r.customer_id || "").replace(/@(c\.us|s\.whatsapp\.net)$/, ""),
        raw_jid: r.customer_id,
        hidden_number: isLidId(r.customer_id),
        name: resolvedName && resolvedName !== "مريض" ? resolvedName : "غير مسجل",
        state: r.state,
        human_takeover: needsHuman,
        last_interaction_at: r.last_interaction_at,
        last_message: lastMsg,
        unread: needsHuman,
      };
    });
    res.json({ conversations });
  });

  /** Portal Direct Message Send from Receptionist */
  app.post("/api/portal/inbox/:phone/send", async (req, res) => {
    const { phone } = req.params;
    const { message } = req.body as { message: string };
    if (!message || !message.trim()) return res.status(400).json({ error: "الرسالة فارغة" });

    try {
      const clinicId = clinicScope(req);
      if (!clinicId) return res.status(403).json({ error: "clinic required" });
      const cleanPhone = phone.replace(/@.*$/, "");
      logger.info({ phone: maskPhone(phone), messageLen: message.length }, "[portal] Staff sending direct WhatsApp message");

      const gwRes = await gwFetch("/internal/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinicId, path: "staff", phone, text: message, message }),
      });

      if (!gwRes.ok) {
        logger.warn({ phone: maskPhone(phone), status: gwRes.status }, "[portal] Gateway rejected direct message");
        return res.status(gwRes.status === 403 ? 403 : 502).json({ error: gwRes.status === 403 ? "لازم المريض يبعت رسالة هنا الأول، وتكون خلال آخر 24 ساعة." : "فشل في إرسال الرسالة عبر بوابة واتساب" });
      }

      setHumanTakeover(phone, true, clinicId);
      setHumanTakeover(cleanPhone, true, clinicId);

      const session = getSession(clinicId, phone);
      if (session) {
        session.setHumanTakeover(true);
        session.msgs.push({ role: "assistant", content: message });
      }

      // Persist to SQLite context history so it shows in the modal and survives reboots
      const db = getDbInstance();
      const persisted =
        getConversationState(phone, clinicId) || getConversationState(cleanPhone, clinicId);
      const history = (persisted?.context?.history as any[]) || (session?.msgs ? [...session.msgs] : []);
      if (!history.some((m) => m.content === message && m.role === "assistant")) {
        history.push({ role: "assistant", content: message });
      }
      const newCtx = { ...(persisted?.context || {}), history };
      const idForms = phoneIdForms(phone);
      db.prepare(
        `UPDATE conversation_state
         SET context = ?, last_interaction_at = ?
         WHERE clinic_id = ? AND customer_id IN (${idForms.map(() => "?").join(", ")})`
      ).run(JSON.stringify(newCtx), new Date().toISOString(), clinicId, ...idForms);

      res.json({ ok: true, phone, message });
    } catch (err) {
      logger.error({ err, phone }, "[portal] Error in direct message route");
      res.status(500).json({ error: "فشل في إرسال الرسالة لواتساب" });
    }
  });

  /**
   * Operator: link a WhatsApp business number to a clinic, which is what Cloud API inbound
   * routing resolves on. INTEGRATION.md used to say to call `linkWhatsAppAccount` from code,
   * which a buyer cannot do; this is the operator path.
   */
  app.post("/api/clinics/:id/whatsapp-account", (req, res) => {
    if (!hasOperatorCredential(req)) {
      return res.status(403).json({ error: "operator credential required (x-internal-token)" });
    }
    const clinicId = Number(req.params.id);
    if (!Number.isFinite(clinicId) || !getClinicById(clinicId)) {
      return res.status(404).json({ error: "clinic not found" });
    }
    const phoneNumberId = String(req.body?.phone_number_id ?? "").trim();
    const toNumber = String(req.body?.to_number ?? "").trim();
    if (!phoneNumberId || !toNumber) {
      return res.status(400).json({ error: "phone_number_id and to_number are required" });
    }
    try {
      const account = linkWhatsAppAccount({
        clinic_id: clinicId,
        phone_number_id: phoneNumberId,
        to_number: toNumber,
        waba_account_id: req.body?.waba_account_id ? String(req.body.waba_account_id) : undefined,
      });
      res.json({ ok: true, account });
    } catch (err) {
      if (err instanceof NumberConflictError) {
        return res.status(409).json({ error: err.message });
      }
      res.status(500).json({ error: "could not link the number" });
    }
  });

  /** Operator: the numbers linked to one clinic. */
  app.get("/api/clinics/:id/whatsapp-account", (req, res) => {
    if (!hasOperatorCredential(req)) {
      return res.status(403).json({ error: "operator credential required (x-internal-token)" });
    }
    const clinicId = Number(req.params.id);
    if (!Number.isFinite(clinicId) || !getClinicById(clinicId)) {
      return res.status(404).json({ error: "clinic not found" });
    }
    res.json({ ok: true, accounts: listWhatsAppAccounts(clinicId) });
  });

  /**
   * WhatsApp channel & QR status. One handler, two paths: /api/channels/status is the older
   * name kept as an alias so existing callers do not break.
   */
  const handleChannelsStatus = async (_req: express.Request, res: express.Response) => {
    try {
      const [healthRes, qrRes, debugRes] = await Promise.allSettled([
        gwFetch("/health", { signal: AbortSignal.timeout(2500) }),
        gwFetch("/qr.json", { signal: AbortSignal.timeout(2500) }),
        gwFetch("/debug-session", { signal: AbortSignal.timeout(2500) }),
      ]);

      let isHealthy = false;
      let qrData: any = null;
      let debugData: any = null;

      if (healthRes.status === "fulfilled" && healthRes.value.ok) {
        isHealthy = true;
      }
      if (qrRes.status === "fulfilled" && qrRes.value.ok) {
        qrData = await qrRes.value.json().catch(() => null);
      }
      if (debugRes.status === "fulfilled" && debugRes.value.ok) {
        debugData = await debugRes.value.json().catch(() => null);
      }

      const isConnected = isHealthy && debugData?.state === "CONNECTED";
      const wid = debugData?.info?.wid || "";
      const phone = wid.replace(/@c\.us$/, "");
      const pushname = debugData?.info?.pushname || "";

      res.json({
        ok: true,
        connected: isConnected,
        phone: phone || null,
        pushname: pushname || null,
        hasQr: !!(qrData && qrData.qr),
        qr: qrData?.qr || null,
        status: isConnected ? "ready" : qrData?.qr ? "qr" : isHealthy ? "ready" : "offline",
      });
    } catch {
      res.json({ ok: false, connected: false, status: "offline" });
    }
  };
  app.get("/api/channels/status", handleChannelsStatus);
  app.get("/api/portal/channels/status", handleChannelsStatus);

  /** Disconnect WhatsApp session from portal */
  app.post("/api/portal/channels/disconnect", async (req, res) => {
    // The gateway holds the clinic's WhatsApp session: disconnecting it is an owner action.
    if (!ownerOnly(req, res)) return;
    try {
      const resp = await gwFetch("/disconnect", { method: "POST" });
      const data = await resp.json().catch(() => ({ ok: false }));
      res.json(data);
    } catch (err: any) {
      res.status(500).json({ error: "gateway_offline" });
    }
  });

  /** Proxy /qr, /qr.json, /qrcode.min.js to gateway */
  app.get("/qr", async (req, res) => {
    if (!ownerOnly(req, res)) return;
    if (qrRateLimited(req)) return res.status(429).json({ error: "too_many_qr_requests" });
    try {
      const resp = await gwFetch("/qr");
      const html = await resp.text();
      res.type("html").send(html);
    } catch {
      res.status(502).send("Gateway offline");
    }
  });

  app.get("/qr.json", async (req, res) => {
    if (!ownerOnly(req, res)) return;
    if (qrRateLimited(req)) return res.status(429).json({ error: "too_many_qr_requests" });
    try {
      const resp = await gwFetch("/qr.json");
      const data = await resp.json().catch(() => ({ error: "no_qr" }));
      res.status(resp.status).json(data);
    } catch {
      res.status(502).json({ error: "gateway_offline" });
    }
  });

  /**
   * Tailwind, served from this origin (security review L8). The Play CDN was a third-party script
   * with full access to the session page and no integrity hash; this is the pinned 3.4.16 build,
   * vendored in the image.
   */
  app.get("/tailwind.min.js", (_req, res) => {
    try {
      const css = readFileSync(new URL("../assets/tailwind-3.4.16.min.js", import.meta.url));
      res.type("application/javascript").set("Cache-Control", "public, max-age=31536000, immutable").send(css);
    } catch {
      res.status(404).type("application/javascript").send("");
    }
  });

  app.get("/qrcode.min.js", async (_req, res) => {
    try {
      const resp = await gwFetch("/qrcode.min.js");
      if (!resp.ok) throw new Error(`gateway answered ${resp.status}`);
      res.type("application/javascript").send(await resp.text());
    } catch {
      // No gateway yet (the documented local shape) or a bad answer: send an empty script. The
      // QR panel already shows "preparing session" when QRCode is undefined, and a 502 here put a
      // console error on every portal page for a reason that has nothing to do with the page.
      res.type("application/javascript").send("");
    }
  });

  /** Portal Auth Login (Secure Password Verification) */
  app.post("/api/portal/auth/login", (req, res) => {
    const { email, password, clinic_slug } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: "البريد الإلكتروني وكلمة المرور مطلوبان" });
    }

    // Ten wrong passwords for one address inside fifteen minutes and the door closes for a
    // while. Without this, a clinic owner's password is guessable at network speed.
    const throttleKey = loginThrottleKey(req, String(email));
    if (loginThrottled(throttleKey)) {
      res.setHeader("Retry-After", String(Math.ceil(LOGIN_WINDOW_MS / 1000)));
      return res.status(429).json({ error: "محاولات دخول كثيرة. حاول بعد ١٥ دقيقة" });
    }

    let targetClinicId: number | undefined = undefined;
    if (clinic_slug) {
      const c = getClinicBySlug(clinic_slug);
      if (c) targetClinicId = c.id;
    }

    const auth = authenticateUser(email, password, targetClinicId);

    if (!auth) {
      recordLoginFailure(throttleKey);
      return res
        .status(401)
        .json({ error: "بيانات الدخول غير صحيحة (تأكد من البريد وكلمة المرور)" });
    }
    loginFailures.delete(throttleKey);

    const userClinics = listClinicsForUser(email);
    // The session's clinic comes from the account's own rows and nowhere else. The old fallback
    // to "the first clinic in the database" would sign a user into another clinic's dashboard on
    // a multi-clinic install, so a session with no resolvable clinic is refused (2026-12-11).
    const ownClinicId = userClinics.length > 0 ? Number(userClinics[0]?.id) : Number(auth.clinic_id ?? 0);
    const primaryClinic = ownClinicId > 0 ? getClinicById(ownClinicId) : null;
    if (!primaryClinic) {
      console.error(
        `[PORTAL AUTH] refusing session for ${email}: no clinic resolves (account clinic ${ownClinicId || "none"})`,
      );
      return res.status(409).json({ error: "لا توجد عيادة مرتبطة بهذا الحساب" });
    }

    let token: string;
    try {
      token = signPortalToken({
        userId: auth.user.id,
        clinicId: primaryClinic.id,
        email: auth.user.email,
        role: auth.user.role as any,
      });
    } catch (err: any) {
      console.error("[PORTAL AUTH] Token generation failed:", err?.message || err);
      return res.status(500).json({
        error: "فشل إنشاء رمز الجلسة (تأكد من ضبط PORTAL_SESSION_SECRET في متغيرات البيئة)",
      });
    }

    setPortalCookie(req, res, token);

    // Dynamic routing: multiple clinics -> select-clinic, single clinic -> direct portal with dynamic clinic_id
    const redirectTo =
      userClinics.length > 1
        ? `/select-clinic?email=${encodeURIComponent(email)}`
        : `/portal?clinic_id=${primaryClinic.id}`;

    // The session travels in the httpOnly cookie only (review H1). Nothing in the page needs a
    // JavaScript-readable copy of the credential.
    res.json({
      ok: true,
      clinic: {
        id: primaryClinic.id,
        name: primaryClinic.name,
        slug: primaryClinic.slug,
        phone: primaryClinic.phone,
        address: primaryClinic.address,
        plan: primaryClinic.plan || "Pro",
      },
      clinics: userClinics,
      redirectTo,
      user: auth.user,
    });
  });

  /**
   * Logout (review L7). Clearing the cookie is what ends the session for this browser; the token
   * itself stays valid until it expires, which is why the window is one hour.
   */
  app.post("/api/portal/auth/logout", (req, res) => {
    // Revoke server-side, not just in the browser (review N3): the old cookie answered 200 after
    // logout. Public on purpose, so a dead or expired session can still clear itself.
    const token = extractToken(req);
    if (token) revokePortalToken(token);
    res.clearCookie("portal_token", { path: "/" });
    res.json({ ok: true });
  });

  /** Portal Auth Sign Up (Creates New Clinic + Owner Account with Hashed Password) */
  /** The signup form in the portal posts to /register; keep both paths working. */
  app.post("/api/portal/auth/register", (req, res, next) => res.redirect(307, "/api/portal/auth/signup") as any);

  app.post("/api/portal/auth/signup", (req, res) => {
    // Signup creates a clinic and its owner, so it is the same operator decision as the routes
    // above: closed by default, opened by ALLOW_SELF_SERVE_SIGNUP. The one exception is a fresh
    // install with no account at all - otherwise a buyer's first run has no way in.
    const anyUser =
      (getDbInstance().prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n > 0;
    if (!selfServeSignupAllowed() && anyUser) {
      return res.status(403).json({
        error:
          "التسجيل الذاتي متوقف (self-serve signup disabled: ALLOW_SELF_SERVE_SIGNUP=false). An operator creates clinics; ask them to set you up.",
      });
    }
    // The first-run exception is a privilege: whoever reaches this route first becomes the clinic
    // owner. It is granted to the machine itself (loopback) or to a request carrying the claim
    // code printed at boot, never to an anonymous request from the network (2026-12-10).
    if (!selfServeSignupAllowed() && !anyUser && !operatorMayClaimFirstRun(req)) {
      return res.status(403).json({
        error:
          "التسجيل الذاتي متوقف (self-serve signup disabled). Claim the fresh install from the server itself, or send the x-first-run-token header printed in the engine log.",
      });
    }
    const { name, phone, address, specialty, email, password } = req.body;
    if (!name || !phone || !email || !password) {
      return res.status(400).json({
        error: "اسم العيادة، رقم الهاتف، البريد الإلكتروني وكلمة المرور كلها حقول إلزامية",
      });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email))) {
      return res.status(400).json({ error: "البريد الإلكتروني غير صالح (invalid email address)" });
    }
    if (String(password).length < 10) {
      return res.status(400).json({
        error: "كلمة المرور قصيرة: ١٠ أحرف على الأقل (password must be at least 10 characters)",
      });
    }
    // One email, one account (2026-12-10). The table only makes an email unique per clinic, so a
    // second signup with the same address created a second clinic whose owner could never sign
    // in: login resolves the email to the first clinic. Refuse it here instead.
    const existingAccount = getDbInstance()
      .prepare('SELECT 1 AS n FROM "user" WHERE lower(email) = lower(?) LIMIT 1')
      .get(String(email).trim());
    if (existingAccount) {
      return res.status(409).json({
        error:
          "البريد الإلكتروني مسجّل بالفعل — سجّل الدخول أو استخدم بريدًا آخر (an account with this email already exists: sign in, or use another address)",
      });
    }

    let firstRunClaim = false;
    const db = getDbInstance();
    try {
      // Review L5: the first-run exception is the only way in on a fresh install, so the count and
      // the insert have to be one atomic step. BEGIN IMMEDIATE takes the write lock first, so a
      // second simultaneous signup sees the owner row the first one committed and is refused.
      if (!selfServeSignupAllowed()) {
        // One row, one winner: the claim table has a primary key of 1, so a second concurrent
        // signup on a fresh install fails the insert instead of creating a second owner.
        try {
          db.prepare("INSERT INTO first_run_claim (id, claimed_at) VALUES (1, ?)").run(
            new Date().toISOString(),
          );
          firstRunClaim = true;
        } catch {
          return res.status(403).json({
            error:
              "التسجيل الذاتي متوقف (self-serve signup disabled: ALLOW_SELF_SERVE_SIGNUP=false). An operator creates clinics; ask them to set you up.",
          });
        }
      }
      const newClinic = createClinic({
        name,
        phone,
        address: address || "القاهرة، مصر",
        status: "active",
        plan: "pro",
        working_hours: {
          sat: [["09:00", "22:00"]],
          sun: [["09:00", "22:00"]],
          mon: [["09:00", "22:00"]],
          tue: [["09:00", "22:00"]],
          wed: [["09:00", "22:00"]],
          thu: [["09:00", "22:00"]],
        },
        slot_minutes: 20,
        tz: process.env.CLINIC_TZ || "Africa/Cairo",
        services: [{ name: specialty || "كشف واستشارة" }],
        doctors: [
          {
            name: name.includes("الشفاء")
              ? "د. سمير عثمان"
              : name.startsWith("د.")
                ? name
                : `د. ${name.replace(/^عيادة\s+/i, "")}`,
            specialty: specialty || "استشاري عام",
          },
        ],
        price_list: [{ service: "كشف عام", price: 400, currency: "EGP" }],
      });

      const user = createUser({
        clinic_id: newClinic.id,
        email,
        password,
        role: "owner",
      });

      firstRunClaim = false;

      let token: string;
      try {
        token = signPortalToken({
          userId: user.id,
          clinicId: newClinic.id,
          email: user.email,
          role: user.role as any,
        });
      } catch (err: any) {
        console.error("[PORTAL AUTH] Token generation failed:", err?.message || err);
        return res.status(500).json({
          error: "فشل إنشاء رمز الجلسة (تأكد من ضبط PORTAL_SESSION_SECRET في متغيرات البيئة)",
        });
      }

      setPortalCookie(req, res, token);

      res.json({
        ok: true,
        clinic: newClinic,
        user,
      });
    } catch (err: any) {
      if (firstRunClaim) {
        try {
          db.prepare("DELETE FROM first_run_claim WHERE id = 1").run();
        } catch {
          // the next signup will simply be refused; an operator can clear the row
        }
      }
      // Review L1: the client gets a code, the log keeps the SQLite detail.
      console.error("[PORTAL AUTH] signup failed:", err?.message || err);
      res.status(500).json({ error: "فشل في تسجيل العيادة أو الحساب (signup failed)" });
    }
  });

  /** Portal Clinic Onboard (Add New Branch to Existing Owner) */
  app.post("/api/portal/clinic/onboard", (req, res) => {
    // Self-serve signup is off by default: a clinic user (owner included) cannot create clinics.
    if (!selfServeSignupAllowed()) {
      return res.status(403).json({
        error:
          "التسجيل الذاتي للعيادات متوقف (self-serve signup disabled: ALLOW_SELF_SERVE_SIGNUP=false). An operator creates clinics.",
      });
    }
    const { name, phone, address, specialty, email } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: "اسم العيادة ورقم الهاتف مطلوبان" });
    }
    try {
      const newClinic = createClinic({
        name,
        phone,
        address: address || "القاهرة، مصر",
        status: "active",
        plan: "pro",
        working_hours: {
          sat: [["09:00", "22:00"]],
          sun: [["09:00", "22:00"]],
          mon: [["09:00", "22:00"]],
          tue: [["09:00", "22:00"]],
          wed: [["09:00", "22:00"]],
          thu: [["09:00", "22:00"]],
        },
        slot_minutes: 20,
        tz: process.env.CLINIC_TZ || "Africa/Cairo",
        services: [{ name: specialty || "كشف واستشارة" }],
        doctors: [
          {
            name: name.startsWith("د.") ? name : `د. ${name.replace(/^عيادة\s+/i, "")}`,
            specialty: specialty || "استشاري عام",
          },
        ],
        price_list: [{ service: "كشف عام", price: 400, currency: "EGP" }],
      });

      // If user email passed, link branch to owner
      if (email) {
        const db = getDbInstance();
        const existingUsers = db
          .prepare('SELECT * FROM "user" WHERE email = ?')
          .all(email.toLowerCase().trim()) as any[];
        if (existingUsers.length > 0) {
          db.prepare(
            `INSERT INTO "user" (clinic_id, email, password_hash, role, active) VALUES (?, ?, ?, 'owner', 1)`
          ).run(newClinic.id, email.toLowerCase().trim(), existingUsers[0].password_hash);
        }
      }

      res.json({ ok: true, clinic: newClinic });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || "فشل في تسجيل الفرع الجديد" });
    }
  });

  /** Portal Auth Me (Verify Session Token) */
  app.get("/api/portal/auth/me", (req, res) => {
    const rawToken = extractToken(req);
    const payload = req.portalUser || (rawToken ? verifyPortalToken(rawToken) : null);
    if (!payload || !payload.clinicId) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    // A session that names a clinic which does not exist is refused, not silently re-pointed at
    // the first clinic in the database (2026-12-11).
    const clinic = getClinicById(payload.clinicId);
    if (!clinic) {
      console.error(`[PORTAL AUTH] session names clinic ${payload.clinicId}, which does not exist; refusing`);
      return res.status(409).json({ error: "العيادة المرتبطة بالجلسة غير موجودة" });
    }
    res.json({
      ok: true,
      clinic,
      user: { id: payload.userId, email: payload.email, role: payload.role },
    });
  });

  /** Export Appointments CSV for Portal */
  app.get(["/api/portal/appointments/export.csv", "/api/appointments/export.csv"], (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).send("Clinic not found");

    const appointments = getDbInstance()
      .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC")
      .all(clinic.id) as any[];

    const BOM = "\uFEFF";
    const header = [
      "كود الحجز",
      "اسم المريض",
      "رقم الهاتف",
      "الطبيب / التخصص",
      "وقت الموعد",
      "الحالة",
      "تاريخ الحجز",
    ].join(",");
    const rows = appointments.map((a) =>
      [
        csvCell(a.id),
        csvCell(a.name || "مريض"),
        csvCell(a.phone),
        csvCell(a.doctor_name || "د. الكشف العام"),
        csvCell(formatTime12h(a.start_at)),
        csvCell(a.status === "confirmed" ? "مؤكد" : "ملغي"),
        csvCell(a.created_at || ""),
      ].join(",")
    );

    const csvContent = BOM + [header, ...rows].join("\r\n");
    const filename = `appointments-${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csvContent);
  });

  /** Get Clinic Settings */
  app.get(["/api/portal/clinic/settings", "/api/clinic/settings"], (req, res) => {
    const clinicId = clinicScope(req);
    const clinic = getClinicById(clinicId);
    if (!clinic) return res.status(404).json({ error: "clinic not found" });
    res.json(clinic);
  });

  /** Internal endpoint for gateway clinic resolver */
  /**
   * A clinic's own Cloud API credentials (2026-12-13). The gateway asks for the clinic the reply
   * belongs to and sends on that clinic's number id with that clinic's token. Missing credentials
   * answer 404 so the send fails closed instead of borrowing another clinic's number.
   */
  app.get("/internal/whatsapp/cloud-credentials/:clinicId", (req, res) => {
    const clinicId = Number(req.params.clinicId);
    if (!Number.isInteger(clinicId) || clinicId <= 0) {
      res.status(400).json({ error: "invalid clinic id" });
      return;
    }
    const credentials = cloudCredentialsForClinic(clinicId);
    if (!credentials) {
      res.status(404).json({ error: "no cloud api credentials for this clinic" });
      return;
    }
    res.json({ phoneNumberId: credentials.phone_number_id, accessToken: credentials.access_token });
  });

  app.get("/internal/clinic/:phoneNumberId", (req, res) => {
    const { phoneNumberId } = req.params;
    const clinic = resolveClinicByPhoneNumberId(phoneNumberId);
    if (!clinic) {
      res.status(404).json({ error: "clinic not found for phone_number_id" });
      return;
    }
    res.json({ clinicId: clinic.id, name: clinic.name, tz: clinic.tz });
  });

  /** Inbound WhatsApp Event Handler (Supports Text & Voice Notes) */
  app.post("/internal/event", async (req, res) => {
    const envelope = internalEventSchema.safeParse(req.body);
    if (!envelope.success) {
      res.status(400).json({ error: "invalid event envelope" });
      return;
    }

    if (envelope.data.type !== "message.created") {
      res.json({});
      return;
    }

    const payload = messageCreatedSchema.safeParse(envelope.data.payload);
    if (!payload.success) {
      res.status(400).json({ error: "invalid message.created payload" });
      return;
    }
    const msg = payload.data;

    const clinicId = msg.clinic_id;
    if (!clinicId) {
      res.status(400).json({ error: "clinic_id required" });
      return;
    }
    if (!getClinicById(clinicId)) {
      res.status(400).json({ error: "clinic_id unknown" });
      return;
    }
    const media = msg.isMedia || msg.kind !== "text" || !!msg.mediaBase64;
    if (msg.mediaBase64 && mediaTooLarge(msg.mediaBase64)) {
      res.status(413).json({ error: "payload_too_large" });
      return;
    }
    const retryAfter = inboundLimits.take(clinicId, msg.phone, media);
    if (retryAfter) {
      res.set("Retry-After", String(retryAfter)).status(429).json({ error: "sender_rate_limited" });
      return;
    }
    const releaseMedia = media ? inboundLimits.beginMedia(req, clinicId) : null;
    if (media && !releaseMedia) {
      res.set("Retry-After", "2").status(429).json({ error: "media_busy" });
      return;
    }
    try {
      // A voice note is transcribed and answered as if it had been typed (2026-12-11): in Egypt most
      // patients speak. If the audio is missing, unreadable or empty, the patient gets the honest
      // per-kind line instead of silence.
      let inbound = msg;
      if (msg.kind === "voice") {
        const audio = (msg as { mediaBase64?: string }).mediaBase64;
        const mime = (msg as { mediaMime?: string }).mediaMime ?? "audio/ogg";
        logger.info(
          {
            phone: maskPhone(msg.phone),
            kind: msg.kind,
            mime,
            base64Chars: audio?.length ?? 0,
            bytes: audio ? Math.floor((audio.length * 3) / 4) : 0,
          },
          audio ? "voice note received — transcribing" : "voice note arrived with no audio bytes — answering the notice",
        );
        const said = audio ? await transcribeAudio(audio, mime).catch(() => "") : "";
        if (said && said.trim().length > 0) {
          inbound = { ...msg, msgText: said.trim(), isMedia: false, kind: "text" } as typeof msg;
          logger.info({ phone: maskPhone(msg.phone), chars: said.trim().length }, "voice note transcribed");
        } else {
          // A voice note we could not turn into words gets the honest "I can't hear this one" line,
          // never the provider-failure apology (2026-12-11): a transcription problem is not an outage.
          logger.warn(
            { phone: maskPhone(msg.phone), mime, base64Chars: audio?.length ?? 0 },
            "voice note transcription empty — answering the notice line",
          );
          res.json({ reply: mediaNotice("voice", mime) });
          return;
        }
      }
      if (inbound.isMedia || inbound.kind !== "text") {
        const mime = String((inbound as { mediaMime?: string }).mediaMime ?? "");
        const isPicture = inbound.kind === "image" || mime.toLowerCase().startsWith("image/");
        const isDoc = /pdf|document|sheet|word|excel|presentation/i.test(mime);
        if (isPicture || isDoc) {
          // The bot cannot see a photo, but the clinic can: tell the patient a human will look at it
          // and put it in front of that human in the dashboard (2026-12-11, his requirement). The
          // picture itself is in the clinic's own WhatsApp chat, which is where staff open it.
          const label = isPicture ? "صورة" : "ملف";
          const patientName = (() => {
            try {
              return getCustomerByPhone(msg.phone.replace(/@.*$/, ""), eventClinicId(msg))?.name ?? null;
            } catch {
              return null;
            }
          })();
          createNotification({
            clinic_id: eventClinicId(msg),
            kind: "media_review",
            phone: msg.phone.replace(/@.*$/, ""),
            patient_name: patientName,
            message: `بعت ${label} ومحتاج حد من الفريق يشوفه (${mime || inbound.kind})`,
            bot_reply: null,
            detail: { kind: inbound.kind, mime: mime || null },
          });
          logger.info(
            { phone: maskPhone(msg.phone), kind: inbound.kind, mime },
            "patient media queued for staff review",
          );
          res.json({ reply: mediaReviewNotice(isPicture ? "image" : "document") });
          return;
        }
        // Nothing the model could answer: name what arrived and ask for text (2026-12-11).
        res.json({ reply: mediaNotice(inbound.kind, (inbound as { mediaMime?: string }).mediaMime) });
        return;
      }
      const bodyText = String(inbound.msgText ?? "")
        .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
        .trim();
      if (bodyText.length === 0) {
        // A text message with no text in it: only zero-width characters and spaces (2026-12-11).
        res.json({ reply: EMPTY_TEXT_NOTICE });
        return;
      }

      const logClinicId = eventClinicId(msg);
      // `inbound` carries the transcribed words of a voice note; `msg` does not. Passing `msg` on
      // gave the turn an empty user message, so the transcript sent to the model ended with the
      // previous assistant turn and Gemini rejected it outright: "Requests ending with a model turn
      // are not supported." That is the 400 that put two glitch lines on his live thread
      // (2026-12-11 21:47 and 21:51), and it alternated because a turn only failed once the thread
      // already had an assistant reply in it.
      logMessage(logClinicId, msg.phone.replace(/@.*$/, ""), "in", inbound.msgText ?? "");
      // Turns are queued per clinic and served round-robin, so a burst at one clinic delays only
      // that clinic's own patients (2026-12-09).
      const failedText = inbound.msgText ?? "";
      const failedLang = failedText && !/[\u0600-\u06FF]/.test(failedText) ? "en" : "ar";
      const failedPhone = msg.phone.replace(/@.*$/, "");
      let reply = "";
      try {
        // One conversation at a time: two messages from the same patient in a row must not race
        // (2026-12-13).
        const conversationKey = `${logClinicId}:${failedPhone}`;
        reply = await turnQueue.run(logClinicId, () => handleTextMessage(inbound), conversationKey);
      } catch (err) {
        // Nothing thrown while serving one patient may reach the caller as a hang or the process as
        // an unhandled rejection (2026-12-10). The queue overflow and any other failure (a busy or
        // failing database, a bug) both end the same way: the patient gets the apology line, staff
        // see the message, and every other chat keeps being served.
        let finalErr: unknown = err;
        // A busy database is a wait, not a lost booking: the other writer finishes and the turn is
        // taken again once before anyone is told to resend (2026-12-10).
        if (!(err instanceof QueueOverflowError) && isBusyDatabaseError(err)) {
          logger.warn(
            { phone: maskPhone(msg.phone), sqliteCode: sqliteCodeOf(err) },
            "database busy — taking the turn again once",
          );
          // Nothing is journalled for the retry itself: a turn that recovers must not leave a line
          // behind, or a count of the journal over-reports what was actually lost (2026-12-11).
          await new Promise((resolve) => setTimeout(resolve, 1500));
          try {
            reply = await turnQueue.run(logClinicId, () => handleTextMessage(inbound));
            finalErr = null;
          } catch (retryErr) {
            finalErr = retryErr;
          }
        }
        if (finalErr) {
          // The record of this turn goes to a file beside the database, not into it: when the
          // database is the thing that failed, a row written there fails too and the message leaves
          // no trace anywhere (2026-12-10). The file is what the dashboard counts and what an
          // operator can tail or alert on.
          journalSkippedTurn({
            clinic_id: logClinicId,
            phone: failedPhone,
            reason: "skipped",
            text: failedText.slice(0, 500),
            error: sqliteCodeOf(finalErr) ?? String((finalErr as Error)?.message ?? finalErr),
          });
          if (finalErr instanceof QueueOverflowError) {
            try {
              recordSilentMessage(msg, "skipped", failedText);
            } catch {}
          } else {
            logger.error(
              { phone: maskPhone(msg.phone), sqliteCode: sqliteCodeOf(finalErr), err: finalErr },
              "turn failed — answering with the apology line instead of failing the request",
            );
            try {
              recordSilentMessage(msg, "skipped", failedText);
            } catch {}
          }
          reply = transientReply(failedLang);
        }
      }
      if (typeof reply === "string" && reply.trim()) {
        logMessage(logClinicId, msg.phone.replace(/@.*$/, ""), "out", reply);
      }
      const body = engineReplySchema.safeParse({ reply });
      res.json(body.success ? body.data : { reply: TEXT_ONLY_NOTICE });
    } finally {
      releaseMedia?.();
    }
  });

  // Last stop for anything a handler threw (2026-12-10): log it, answer the caller, keep serving.
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    const type = (err as { type?: string } | null)?.type;
    if (type === "entity.too.large") { res.status(413).json({ error: "payload_too_large" }); return; }
    if (type === "entity.parse.failed" || type === "request.size.invalid") {
      res.status(400).json({ error: "invalid_json" }); return;
    }
    const sqliteCode = (err as { code?: string } | null)?.code;
    logger.error({ err, path: req.path, sqliteCode }, "request failed");
    res.status(500).json({ error: "internal_error" });
  });

  return app;
}
