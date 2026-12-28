import { stripInventedReason, enforceCancelFlow, doctorChoiceQuestion, needsDoctorChoice } from "./doctorChoice.js";
import { autoResumeMinutes, clinicCannotBookYet, isTransientEscalate, noShowAcknowledgement, shouldAutoResume, transientReply, } from "./handoff.js";
import { ensureConfirmationDetails } from "./confirmation.js";
import { fixRelativeDayWords, stripUnbackedPromise, stripUnclaimedChoice } from "./promiseGuard.js";
import { asksAboutService, serviceFromClinic } from "./serviceAnswers.js";
import { dropRepeatedNameRequest } from "./nameGuard.js";
import { haggleAsked, haggleReply, deadEndReply, isBareInformationDeadEnd, promisesStaffFollowUp, claimsHumanFollowUp, priceQuestionAsked, normalizePriceText, refersToClinicPhone, unpricedReply, unpricedReplyGeneric, unpricedServiceAsked, } from "./unpricedService.js";
import { QueueOverflowError, turnQueue } from "./turnQueue.js";
import { aheadOf, averageServiceMinutes, callNext, closeQueue, estimateClock, expireMissed, openQueue, queueNow, setTicketStatus } from "./queue.js";
import { transcribeAudio } from "./transcription.js";
import { createInboundLimits, INBOUND_BODY_LIMIT, mediaTooLarge } from "./inboundLimits.js";
import { answerOffTopic, answerTakenSlotQuestion, isFrancoArabic, escalateRepeatedComplaint, stripFalseCompletionClaim, scrubForeignPhones, ensureAddressOnLocationQuestion, isVagueAgreement, isBareYes, isFreshBookingIntent, normalizeArabicLetters, proposeFirstSlot, resolveBareYes, } from "./guards.js";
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
import { engineReplySchema, internalEventSchema, messageCreatedSchema, DEFAULT_GATEWAY_URL, } from "@ai-front-desk/contracts";
import { runModelFirstTurn, readPendingModelBooking, readModelSlotOffer } from "./modelTurn.js";
import { askLLM, withLlmTurnBudget, formatTime12h, toEnglishClinicName, toEnglishDoctor, toEnglishService, priceFacts, currencyAr, slotPeriod, claimsBooking, takeLastLlmUsage, renderProposedSlotContext, renderOfferedSlotsContext } from "./llm.js";
import { getDbInstance } from "./db.js";
import { getUsageToday, recordTurn } from "./db/usage.js";
import { logger } from "./logging.js";
/**
 * Is this message nothing but a greeting? Both languages, every spelling a patient actually types
 * (2026-12-13). «سلام» and "good morning" were missing, so they reached the model, which greeted back
 * and asked nothing.
 */
export function isGreetingOnly(text) {
    const raw = String(text ?? "").trim();
    if (!raw)
        return false;
    const isOne = (segment) => {
        const stripped = normalizeArabicLetters(segment).replace(/[!?.؟، ]+$/, "").trim();
        if (!stripped)
            return false;
        const ar = /^(?:و?عليكم السلام|السلام عليكم|سلام عليكم)(?: ورحمه? الله(?: وبركاته)?)?$|^(?:اهلا|اهلين|اهلا وسهلا|اهلا بيك|اهلاً بيك|مرحبا|مرحباً|هلا|الو|هاي|ازيك|ازيكم|سلام|سلامو|صباح الخير|صباح النور|صباح الفل|صباحو|مساء الخير|مساء النور|مساء الفل)$/i;
        const en = /^(?:hi|hello|hey|heya|hiya|salam|salaam|morning|evening)(?: there)?[!?. ]*$|^good (?:morning|afternoon|evening|day)[!?. ]*$/i;
        return ar.test(stripped) || en.test(segment.trim());
    };
    const segments = raw.split(/[,،;]+/).map((x) => x.trim()).filter(Boolean);
    return segments.length > 0 && segments.every(isOne);
}
import { operatorMayClaimFirstRun } from "./firstRun.js";
import { journalSkippedTurn, readSkippedTurns } from "./skipJournal.js";
import { Conversation, choiceSourceFor, patientNamedThisClock } from "./conversation.js";
import { SlotChoiceRequiredError } from "./errors.js";
import { choiceTrace, choiceTraceTurnStart } from "./choiceTrace.js";
import { listMultiDayAvailableSlots, listAvailableSlots, dayPlan, nowNaiveInZone, revalidateSlot, canonicalDoctor, resolveDoctorName, slotGoneReason, templateSlots, } from "./booking.js";
import { todayInZone, naiveToUtc, detectLanguage, engineNowMs, } from "@ai-front-desk/contracts";
/** Canonical Gateway URL for WhatsApp message dispatch and status proxies */
const GATEWAY_URL = (process.env.GATEWAY_URL && process.env.GATEWAY_URL.trim()) || DEFAULT_GATEWAY_URL;
/** Every call to the gateway carries the internal token; the gateway rejects anything else. */
const gwFetch = (path, init = {}) => fetch(`${GATEWAY_URL}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), ...internalHeaders() },
});
import { getClinicById, getClinicBySlug, createClinic, updateClinic, listClinics, countClinics, } from "./db/clinic.js";
import { listWhatsAppAccounts, linkWhatsAppAccount, NumberConflictError, resolveClinicByPhoneNumberId, cloudCredentialsForClinic, } from "./db/clinicWhatsAppAccount.js";
import { createAppointment, AppointmentConflictError, getActiveAppointmentByPhone, updateAppointmentAttendance, cancelAppointmentById, rescheduleAppointmentById, listAppointments, sweepOverdueAppointments, } from "./db/appointment.js";
import { writeAudit } from "./db/auditLog.js";
import { createRemindersForAppointment, cancelRemindersForAppointment } from "./db/reminder.js";
import { healthHandler } from "./health.js";
import { dateLabel, dateLabelWithYear } from "./dateLabel.js";
import { DEFAULT_DOCTOR_AR, DEFAULT_DOCTOR_EN, doctorIdFor } from "./doctors.js";
import { cleanPatientName } from "./patientName.js";
import { clinicServiceNames, resolveService } from "./serviceResolve.js";
import { isLidId, phoneKey, toE164 } from "./phoneIds.js";
import { clearTakeoverHolding, getConversationState, getConversationStateAnyForm, markTakeoverHoldingSent, phoneIdForms, setHumanTakeover, takeoverHoldingSent, upsertConversationState, } from "./db/conversationState.js";
import { appointmentTime, asksRescheduleConfirmation, closedDayReply, isAffirmative, isCancelIntent, isNegative, isRescheduleIntent, mentionsClosed, namedWeekday, namesClockTime, parseTargetDate, pastIsoYearDay, pastReferenceDay, sanitizeOfferedTimes, requestedPeriod, } from "./flows.js";
import { judgeProposedSlot } from "./slotOffer.js";
import { guardBookedThread, isBareAcknowledgement, stripDanglingName, stripPhoneNumberAsk, isConfusedPatient, stripPrematureNameAsk, isComplaint, stripBookingOffer, ensureTakenClause, replaceNoSpecialistClaim, stripClaimedHistory, stripTrailingBookingAsk, stripUnaskedPrice, stripUnbackedName, stripUnsolicitedClinicFacts, writePatientReply } from "./llm.js";
import { listKnowledgeBase, upsertKnowledgeBaseItem, deleteKnowledgeBaseItem, matchLocalKnowledge, knowledgeContext, } from "./db/knowledgeBase.js";
import { upsertCustomer, getCustomerAnyForm, getCustomerByPhone, markCustomerErased } from "./db/customer.js";
import { createNotification, listNotifications, unseenCounts, markNotificationsSeen, logMessage, messageStats, canonicalPhone, } from "./db/notification.js";
import { createUser, authenticateUser, listUsersByClinic, setUserActive, listClinicsForUser, hasAnyUser, } from "./db/user.js";
import { renderDashboardHtml } from "./dashboard.js";
import { revokePortalToken } from "./portalAuth.js";
import { renderLoginPageHtml, renderSelectClinicPageHtml } from "./authPages.js";
import { portalAuthMiddleware, signPortalToken, verifyPortalToken, extractToken, } from "./portalAuth.js";
/**
 * WhatsApp allows 4,096 characters in one message, and a patient pasting a long block (or a
 * voice transcript) would put all of it into the prompt, on every turn of the 8-message window.
 * Groq's free tier is already tight on tokens per minute, so one long message could make every
 * following reply fail. Keep the beginning and the end (the ask is usually at one of them).
 */
const INBOUND_TEXT_LIMIT = 1000;
export function clipInboundText(text) {
    if (text.length <= INBOUND_TEXT_LIMIT)
        return text;
    const head = text.slice(0, 700);
    const tail = text.slice(-250);
    return `${head} … ${tail}`;
}
/** A stored conversation older than this is not resumed: the flow would be stale (2026-12-11). */
const STALE_SESSION_MS = 30 * 60_000;
/** Notice when media/voice is received */
const TEXT_ONLY_NOTICE = "أهلاً بك في العيادة. نعتذر، نستقبل الاستفسارات وطلبات الحجز عبر الرسائل النصية فقط حالياً. يسعدنا كتابة رسالتك لمساعدتك فوراً.";
/**
 * A message the bot cannot open: a photo, a location pin, a contact card, a button reply, a
 * revoked message (2026-12-11). These used to arrive with an empty body and were handed to the
 * model as "answer nothing", which produced a reply to no message at all.
 */
/** A text message that carries no characters at all, only zero-width marks or spaces (2026-12-11). */
const EMPTY_TEXT_NOTICE = "وصلتني رسالة فاضية من غير أي كلام. اكتب طلبك وأنا أساعدك على طول.\n\nYour message arrived empty. Type your request and I'll help right away.";
const UNSUPPORTED_MESSAGE_NOTICE = "وصلتني رسالة من نوع مش بقدر أفتحه (لوكيشن، جهة اتصال، أو ستيكر). اكتب طلبك في رسالة نصية وأنا أساعدك على طول.\n\nI can't open that kind of message (a location pin, a contact card or a sticker). Type your request and I'll help right away.";
/**
 * Name what actually arrived (2026-12-11, his note): a patient who sent a voice note should not
 * read a menu of four kinds. Bilingual, and honest about what the bot can and cannot do.
 */
/**
 * A photo or a document the bot cannot read, answered the way he asked for (2026-12-11): it
 * arrived, a person from the clinic will look at it, and the patient is never told that nobody
 * will see it.
 */
export function mediaReviewNotice(kind, lang = "ar") {
    // One language, one sentence, and nothing the bot cannot know (2026-12-24, live: the reply said
    // «وصلتني صورتك» twice, Arabic then English, claiming the bot received a picture it cannot see).
    const what = kind === "image" ? "صورتك" : "ملفك";
    return lang === "en"
        ? `Your ${kind === "image" ? "picture" : "file"} reached the clinic team, and they will look at it and reply here. If something is urgent, type it here.`
        : `${what} وصلت لفريق العيادة، وهما هيبصوا عليها ويردوا عليك هنا. لو في حاجة مستعجلة اكتبها.`;
}
export function mediaNotice(kind, mime) {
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
const sessions = new Map();
/**
 * Test hook: drop every in-memory session, the way a restart does. The conversation must
 * then continue from `conversation_state` alone, or the bot forgets the patient mid-booking.
 */
export function clearSessionsForTest() {
    sessions.clear();
}
function sessionKey(clinicId, phone) {
    return `${clinicId}:${phone.replace(/@.*$/, "")}`;
}
function getSession(clinicId, phone) {
    const direct = sessions.get(sessionKey(clinicId, phone));
    if (direct)
        return direct;
    // Legacy rows may still carry a JID suffix.
    const clean = phone.replace(/@.*$/, "");
    for (const [k, v] of sessions.entries()) {
        const [cid, p] = k.split(":", 2);
        if (Number(cid) === clinicId && p.replace(/@.*$/, "") === clean)
            return v;
    }
    return undefined;
}
function setSession(clinicId, phone, conv) {
    sessions.set(sessionKey(clinicId, phone), conv);
}
function deleteSession(clinicId, phone) {
    sessions.delete(sessionKey(clinicId, phone));
}
/**
 * Self-serve clinic signup. Off by default: the sale shape is source code deployed per clinic,
 * with no billing, email verification or abuse handling, so creating clinics is an operator
 * action. Flipping ALLOW_SELF_SERVE_SIGNUP=true opens POST /api/clinics and
 * POST /api/portal/clinic/onboard for signed-in users.
 */
function selfServeSignupAllowed() {
    return /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_SELF_SERVE_SIGNUP ?? "").trim());
}
/** The clinic a portal request may touch: the token's clinic wins over a query parameter. */
/**
 * The clinic a request acts on. It comes from the session and nowhere else: an anonymous caller
 * gets 0, which every handler answers as 404, instead of the old fallback to `?clinic_id=` and
 * then to clinic 1 (security review C1). Only a platform admin may name another clinic.
 */
function clinicScope(req) {
    const tokenClinic = req.portalUser?.clinicId;
    if (!tokenClinic)
        return 0;
    if (req.portalUser?.role === "platform_admin") {
        const asked = Number(req.query?.clinic_id ?? req.body?.clinic_id);
        if (Number.isFinite(asked) && asked > 0)
            return asked;
    }
    return tokenClinic;
}
// ── Portal login throttle ────────────────────────────────────────────────────
// The supported shape is one engine process, so an in-process Map is enough; a restart clears it.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const loginFailures = new Map();
/**
 * Throttle key (review M5): the account, on purpose. Behind the documented proxy every request
 * shares one address, so an ip|email key let anyone lock the owner out from anywhere. Ten wrong
 * passwords in fifteen minutes now stop that account's logins only.
 */
function loginThrottleKey(_req, email) {
    return email.toLowerCase().trim();
}
function loginThrottled(key) {
    const entry = loginFailures.get(key);
    if (!entry)
        return false;
    if (Date.now() > entry.resetAt) {
        loginFailures.delete(key);
        return false;
    }
    return entry.count >= LOGIN_MAX_FAILURES;
}
function recordLoginFailure(key) {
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
function visibleClinics(req) {
    if (req.portalUser?.role === "platform_admin" || hasOperatorCredential(req))
        return listClinics();
    return listClinicsForUser(String(req.portalUser?.email ?? ""));
}
/** Commit a confirmed booking to the DB */
/** A booking on a multi-service clinic with no service resolved (2026-12-11 round 23). */
export class ServiceRequiredError extends Error {
    options;
    constructor(options) {
        super("a service has to be chosen before the booking is written");
        this.options = options;
        this.name = "ServiceRequiredError";
    }
}
/**
 * Is the message nothing but a day phrase (2026-12-11 round 23)? «السبت الجاي» and «الجمعة القادمة»
 * passed the name validator while a name was owed, so they were written as the patient's name and
 * the held slot booked on the wrong day. A message that still carries a name of its own — «سارة
 * الجمعة» — is the name, which is round 22's fix and must not be undone.
 */
function dayPhraseOnly(text) {
    const t = String(text ?? "");
    const dayWords = /الأحد|الاحد|الاثنين|الاتنين|الثلاثاء|التلات|الأربعاء|الاربع|الخميس|الجمعة|الجمعه|السبت|بكرة|بكره|النهاردة|النهارده|الأسبوع|الاسبوع|الجاية|الجايه|القادمة|القادمه|الجاي|القادم|weekday|sunday|monday|tuesday|wednesday|thursday|friday|saturday|next\s+week/gi;
    if (!dayWords.test(t))
        return false;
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
function heldSlotLengthReply(clinic, held, doctorName, lang) {
    const doctor = canonicalDoctor(clinic, doctorName ?? null) ?? (doctorName || null);
    if (!doctor)
        return null;
    const day = String(held.start_at).slice(0, 10);
    const grid = templateSlots(clinic, day, doctor);
    const sameStart = grid.find((t2) => t2.start_at === held.start_at);
    if (!sameStart || sameStart.end_at === held.end_at)
        return null;
    const minutes = (sl) => Math.round((Date.parse(`${sl.end_at}Z`) - Date.parse(`${sl.start_at}Z`)) / 60000);
    const wasDoctor = (clinic.doctors ?? []).find((d) => d.name !== doctor &&
        templateSlots(clinic, day, d.name).some((t2) => t2.start_at === held.start_at && t2.end_at === held.end_at))?.name ?? null;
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
function isJustATime(text) {
    const t = String(text ?? "").trim();
    return /^(?:خليها|اعملها|يبقى|خليها\s+لي|الساعة|معاد|ميعاد)?\s*[0-9٠-٩]{1,2}\s*[:.٫]\s*[0-9٠-٩]{2}\s*(?:صباحاً|صباحا|مساءً|مساء|ظهراً|ظهرا|الصبح|العصر|بالليل)?$/i.test(t);
}
/** The day question a day phrase gets when it cannot name one day (2026-12-11 round 23). */
function dayQuestion(text, lang) {
    const week = /الأسبوع|الاسبوع|week/i.test(String(text ?? ""));
    if (lang === "en")
        return week ? "Which day next week suits you? Tell me the day and I'll show the free times." : "Which day suits you?";
    return week
        ? "تحب أنهي يوم في الأسبوع الجاي؟ قولي اليوم وأنا أقولك المواعيد الفاضية."
        : "أنهي يوم يناسبك؟";
}
/** Ask for the name while the slot stays held (2026-12-11 round 23). */
function askForName(conversation, phone, clinicId, slot, lang) {
    const ctx = conversation.context;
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
const recentMoves = new Map();
/** Put a just-made move onto the context a confirmation is built from, and store it, so the next
 *  turn cannot answer "you already have an appointment" about the row this turn moved. */
function adoptRecentMove(ctx, phone, appt, persist) {
    if (ctx.movedFrom || !appt)
        return;
    const rec = recentMoves.get(phone);
    if (!rec || rec.to !== appt.start_at || Date.now() - rec.at > 30_000)
        return;
    ctx.movedFrom = rec.from;
    ctx.movedTo = rec.to;
    persist();
}
function bookingDoneHeader(ctx, lang) {
    if (ctx.movedFrom) {
        const fromIso = ctx.movedFrom;
        const toIso = ctx.movedTo ?? ctx.movedFrom;
        // A move that also changes the day names both days (2026-12-11 round 28). "from 10:00 to
        // 9:00" when the day moved too reads as a one-hour shift, and the patient turns up on the
        // wrong day.
        const sameDay = fromIso.slice(0, 10) === toIso.slice(0, 10);
        const label = (iso) => sameDay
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
async function commitBooking(phone, ctx, clinic) {
    const slot = ctx.proposedSlot;
    if (!slot) {
        throw new Error("commitBooking called without a proposed slot");
    }
    // Nothing is written for a time the patient never chose (2026-12-15, final acceptance). The live
    // failure: a patient asked for 5:30, was told it was taken and shown 5:00 / 6:00 / 6:30, said
    // "book it anyway" and then gave a name — and the engine wrote 5:00, the first of the list.
    //
    // The record is set in the flow, at the moment a slot becomes the patient's: they named it, or
    // they agreed to the one time the engine had put in front of them. It is persisted with the rest
    // of the context, so a restart, a resume or a name given on the next turn still finds it. Nothing
    // else stands in for it — not the model's proposal, not a list, not a bare name.
    const chosen = ctx.chosenSlot;
    // The other half of the rule: a time the patient typed themselves is theirs, even when the record
    // was lost (a hold written before this change, a conversation resumed from an older row). Read from
    // the patient's own messages, never from the model's.
    const namedInPatientsWords = (() => {
        const hhmm = String(slot.start_at).slice(11, 16);
        // The patient's message in hand only: an older turn that happened to name the same clock time is
        // not evidence that they chose it now, and letting history stand in for the record was a way for
        // a model-picked time to be written (2026-12-15).
        const said = String(ctx.lastRaw ?? "");
        return !!said && statedClockTime(said) === hhmm;
    })();
    choiceTrace(chosen && chosen.start_at === slot.start_at
        ? "commit-ok"
        : namedInPatientsWords
            ? "commit-ok"
            : "commit-refused", {
        phone: maskPhone(phone),
        slot: slot.start_at,
        record: chosen?.start_at ?? null,
        recordSource: chosen?.source ?? null,
        namedThisTurn: namedInPatientsWords,
        message: String(ctx.lastRaw ?? ""),
    });
    if (!(chosen && chosen.start_at === slot.start_at) && !namedInPatientsWords) {
        logger.warn({ phone: maskPhone(phone), slot: slot.start_at, chosen: chosen?.start_at ?? null }, "nothing in this conversation chose that time — asking which one instead of writing");
        throw new SlotChoiceRequiredError({ start_at: slot.start_at, end_at: slot.end_at }, ctx.offeredSlots ?? null);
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
    if (!revalidateSlot(slot, clinic, ctx.doctorName ?? null)) {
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
        ctx.name = "";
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
        if (names.length > 0 &&
            askedFor &&
            !resolveService(clinic, askedFor) &&
            UNOFFERED_TREATMENT_WORDS.test(normalizeArabicLetters(askedFor))) {
            throw new ServiceRequiredError(names);
        }
        if (names.length > 1) {
            // The patient's own choice wins; a service the model inferred on its own is not a choice
            // (2026-12-11 round 26) — a two-service clinic has two prices, and a bare yes must not pick one.
            const fromPatient = ctx.patientService ? resolveService(clinic, ctx.patientService) : null;
            if (!fromPatient)
                throw new ServiceRequiredError(names);
            ctx.reason = fromPatient;
        }
        else if (names.length === 1) {
            // One service: the booking is for it, whether or not the model said so.
            ctx.reason = names[0];
        }
    }
    const chosenDoctor = canonicalDoctor(clinic, ctx.doctorName);
    const defaultDoctor = chosenDoctor ?? clinic.doctors?.[0]?.name ?? (ctx.language === "en" ? DEFAULT_DOCTOR_EN : DEFAULT_DOCTOR_AR);
    const defaultPatient = ctx.language === "en" ? "Patient" : "مريض";
    // A booking without a patient's name is not a booking (2026-12-15, verifier): the clinic's list
    // showed «مريض» and the patient was told «تم حجز موعدك». Ask for the name instead of writing.
    // The name may already be on the customer record from an earlier turn or visit. A booking still
    // writes with the placeholder when nothing else is known — refusing here broke four legitimate
    // flows, so the name ask has to happen before the commit, in the flow (open, 2026-12-15).
    const savedName = (() => {
        try {
            return cleanPatientName(getCustomerByPhone(phone, clinic.id)?.name ?? null);
        }
        catch {
            return null;
        }
    })();
    // A refused time is never written, whoever asks for it now (2026-12-15). The refusal already told
    // the patient this time is not available; booking it afterwards is the engine contradicting itself.
    const refusedList = ctx.refusedAt ?? [];
    const writeClock = String(slot.start_at).slice(11, 16);
    const namedDayHere = !!parseTargetDate(String(ctx.lastRaw ?? ""), clinic.tz)?.date;
    if (refusedList.includes(slot.start_at) ||
        // The refusal named a clock, not a date («مش هقدر أحجز 3:00 مساءً»), so writing that clock on
        // another day contradicts the sentence the patient already read (2026-12-16). A patient who names
        // the day themselves is choosing that day, so their words still win.
        (!namedDayHere && refusedList.some((r) => String(r).slice(11, 16) === writeClock))) {
        refusedBookingThisTurn.set(`${clinic.id}:${phone.replace(/@.*$/, "")}`, {
            start_at: slot.start_at,
            end_at: slot.end_at,
        });
        logger.warn({ phone }, "commitBooking refused a time this conversation already refused");
        return;
    }
    const patientName = cleanPatientName(ctx.name) ?? savedName;
    if (!patientName || patientName === "مريض" || patientName === "Patient") {
        // A booking without a name is not a booking (2026-12-15, verifier): hold the slot, ask for the
        // name, and let the turn's reply say so at the exit gate. The hold is written to the database
        // here, not left to the caller: the paths that reach this point do not all persist afterwards,
        // and a hold that only lives in memory leaves the name with nothing to complete.
        ctx.awaitingNameForSlot = true;
        nameNeededThisTurn.add(`${clinic.id}:${phone.replace(/@.*$/, "")}`);
        markNameOwed(phone, clinic.id, slot);
        logger.warn({ phone }, "commitBooking without a patient name — asking instead of writing");
        return;
    }
    const appt = createAppointment({
        clinic_id: clinic.id,
        phone,
        name: patientName,
        doctor_name: chosenDoctor ?? defaultDoctor,
        doctor_id: doctorIdFor(clinic.doctors, chosenDoctor ?? defaultDoctor),
        start_at: slot.start_at,
        end_at: slot.end_at,
        reason: ctx.reason ?? undefined,
        status: "confirmed",
        source: "whatsapp",
    });
    // The reminders belong to the booking, not to the next boot (2026-12-24): a booking made on a
    // server that stays up used to have none until a restart.
    try {
        createRemindersForAppointment(appt.id, appt.start_at, clinic);
    }
    catch (err) {
        logger.warn({ err, appointmentId: appt.id }, "reminders for a new booking could not be written");
    }
    // The choice has been used: a later turn in the same conversation cannot lean on it again.
    ctx.chosenSlot = undefined;
    if (ctx.name && ctx.name !== "مريض" && ctx.name !== "Patient") {
        try {
            upsertCustomer({ phone, name: cleanPatientName(ctx.name) ?? ctx.name, language: ctx.language }, clinic.id);
        }
        catch (e) {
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
async function cancelBooking(phone, clinic) {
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
async function rescheduleBooking(phone, newSlot, clinic) {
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
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/**
 * Intelligent helper to extract user-requested hour/time and verify availability directly
 * from clinic SQLite slots. Injects 100% verified factual truth into LLM prompt.
 */
function requestsClinicStaff(text) {
    const t = normalizeArabicLetters(text).toLowerCase();
    return /^(?:(?:لو سمحت|بعد اذنك)[،, ]+)?(?:(?:انا\s+)?(?:عايز|عاوز|عايزة|عاوزة|ممكن|محتاج|محتاجة|اريد|ينفع)\s+)?(?:اكلم|اتكلم مع|اتواصل مع|كلموني|حولني (?:لـ?|على))\s*(?:حد|انسان|بني ادم|موظف(?:ة)?|الاستقبال|فريق العيادة)(?:\s+(?:من العيادة|حقيقي|من الاستقبال))?[؟?!. ]*$/i.test(t) ||
        /^(?:please[ ,]+)?(?:(?:can|could|may) i\s+|i (?:want|need|would like) to\s+)?(?:talk to|speak to|speak with|connect me (?:to|with)|transfer me to)\s+(?:(?:a|the|an)\s+)?(?:real person|person|human|someone|receptionist|staff member|member of (?:your|the) team|reception|front desk)(?:[ ,]+please)?[?.! ]*$/i.test(t);
}
function clinicHoursQuestion(clinic, text, lang) {
    const t = normalizeArabicLetters(text);
    // The hours words are read first (2026-12-16). «فاتحين لحد الساعة كام؟» carries كام, which the
    // price test caught, so an opening-hours question returned nothing and the turn handed it to the
    // clinic team as an unrecorded fact. A question about the hours is about the hours, whatever
    // number word it uses.
    const hoursAsked = /(?:فاتحين|فاتحه|فاتحة|بتفتح|بيفتح|بتفتحوا|بيفتحوا|تفتحوا|بتقفلوا|شغالين|مفتوح|مواعيد (?:العمل|العياده|العيادة)|ساعات العمل|\b(?:open|close|closes|opening|hours|working hours|opening hours|business hours)\b)/i.test(t);
    if (!hoursAsked) {
        if (priceQuestionAsked(t) || namesClockTime(t) || appointmentTime(t) ||
            /حجز|موعد|ميعاد|\b(?:book|bookings?|appointment)\b/i.test(t))
            return null;
        return null;
    }
    const date = parseTargetDate(text, clinic.tz)?.date;
    const show = (day) => dayPlan(clinic, day);
    const intervals = (plan) => plan.intervals.map(([open, close]) => lang === "en"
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
    if (!/(?:امتي|امتى|ساعات|مواعيد|لحد|كام|\b(?:when|hours|what time|till|until)\b)/i.test(t))
        return null;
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
    const runs = [];
    for (const d of named) {
        if (d.sig === "closed")
            continue;
        const same = runs.find((r) => r.sig === d.sig);
        if (same) {
            same.names.push(d.name);
            same.days.push(d.index);
        }
        else
            runs.push({ sig: d.sig, names: [d.name], days: [d.index], plan: d.plan });
    }
    // A closed day in the middle of the week must not make the same hours be said twice (2026-12-13):
    // "Sunday to Thursday ...; Saturday ..." became "Sunday to Thursday and Saturday".
    const label = (names, days) => {
        // Split on real day adjacency, not on array adjacency: Friday is closed, so Saturday is not
        // "Sunday to Saturday" (2026-12-13).
        const parts = [];
        let i = 0;
        while (i < names.length) {
            let j = i;
            while (j + 1 < names.length && days[j + 1] === days[j] + 1)
                j += 1;
            const span = names.slice(i, j + 1);
            if (span.length >= 3)
                parts.push(`${span[0]}${lang === "en" ? " to " : " لحد "}${span[span.length - 1]}`);
            else
                parts.push(...span);
            i = j + 1;
        }
        return parts.join(lang === "en" ? " and " : " و");
    };
    const openParts = runs.map((r) => `${label(r.names, r.days)} ${intervals(r.plan)}`);
    const closedNames = named.filter((d) => d.sig === "closed").map((d) => d.name);
    if (!openParts.length)
        return null;
    if (lang === "en") {
        return (`The clinic is open ${openParts.join("; ")}.` +
            (closedNames.length ? ` Closed: ${closedNames.join(", ")}.` : ""));
    }
    return (`العيادة فاتحة ${openParts.join("؛ ")}.` +
        (closedNames.length ? ` ومقفولة ${closedNames.join("، ")}.` : ""));
}
/** Refusals of a doctor's name, in both languages. */
/** What the database holds for this patient's live appointment, for the claim guard. */
const DOCTOR_ROLE = {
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
const DELETION_REQUEST_AR = /(?:امسح|امسحوا|احذف|احذفوا|شيل|شيلوا|مسح|حذف)\s*(?:لي\s*)?(?:كل\s*)?(?:ال)?(?:بيانات|بياناتي|بياناتى|حساب|حسابي|حسابى|معلومات|معلوماتي)|(?:عايز|عاوز|أريد|اريد|ممكن)\s*(?:انكم|إنكم|انك|إنك)?\s*(?:تمسح|تحذف|تشيل)/i;
const DELETION_REQUEST_EN = /(?:delete|remove|erase|wipe)\s+(?:all\s+)?(?:of\s+)?(?:my\s+)?(?:data|information|info|account|details)|(?:i\s+want|i'?d\s+like|please)\s+(?:you\s+)?to\s+(?:delete|remove|erase)\s+(?:my\s+)?(?:data|information|account)/i;
export function isDataDeletionRequest(text) {
    const t = String(text ?? "").trim();
    if (!t)
        return false;
    return DELETION_REQUEST_AR.test(t) || DELETION_REQUEST_EN.test(t);
}
/** What a patient asking for deletion hears: the request went to the clinic, nothing was erased. */
export function deletionRequestReply(lang) {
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
const PURE_DECLINE_AR = /^(?:(?:لا|لأ)\s*(?:شكرا|شكراً|متشكر|متشكرة|متشكرين)(?:\s*جزيلا|\s*جزيلاً)?|شكرا\s*جزيلا|شكراً\s*جزيلاً)$|^(?:مش\s*محتاج|مش\s*محتاجة|مش\s*محتاجين|مش\s*دلوقتي|مش\s*دلوقت|مش\s*لازم|مفيش\s*داعي|مفيش\s*لازم|خلاص\s*كده|خلاص\s*بلاش|خلاص\s*مش\s*عايز|خلاص\s*مش\s*عاوز|خلاص\s*مش\s*عايزة|خلاص\s*مش\s*عاوزة|بلاش|سيبها|سيبها\s*كده|سيبك|لا\s*خلاص|مش\s*عايز|مش\s*عاوز|مش\s*عايزة|مش\s*عاوزة|مش\s*هحتاج|هستغنى|استغنى)$/i;
const PURE_DECLINE_EN = /^no[,.!\s]+(?:thanks|thank\s*you|thx|ty)$|^(?:not\s*now|not\s*right\s*now|not\s*now\s*thanks|never\s*mind|nevermind|nvm|no\s*need|no\s*need\s*thanks|i'?m\s*good|i\s*am\s*good|i'?m\s*good\s*thanks|all\s*good|we'?re\s*good|that'?s\s*all|that'?s\s*all\s*thanks|that'?s\s*it|nothing\s*else|nothing\s*else\s*thanks|i'?m\s*fine|i'?m\s*fine\s*thanks|ok\s*thanks|okay\s*thanks|bye|goodbye)$/i;
export function isPureDecline(text) {
    const t = String(text ?? "").trim().replace(/[.!،؟…\s]+$/g, "");
    if (!t || t.length > 40)
        return false;
    return PURE_DECLINE_AR.test(t) || PURE_DECLINE_EN.test(t);
}
/** The closing line a declining patient gets: no question, no promise of a reply. */
export function closingLine(lang) {
    return lang === "en" ? "No problem. I'm here if you need anything else." : "تمام، تحت أمرك في أي وقت.";
}
function snapshotAppointment(phone, clinicId) {
    try {
        // Exact match on the E.164 key, not a tail match (2026-12-18): the loose form here was the
        // same defect as the one in getActiveAppointmentByPhone - a number sharing its last digits
        // read another patient's row, and a turn could decide it had just booked when it had not.
        const key = toE164(phone);
        if (!key)
            return { id: null, status: null, start_at: null, count: 0, attendance: null };
        const rows = getDbInstance()
            .prepare("SELECT id, status, start_at, attendance_status FROM appointment WHERE clinic_id = ? AND e164(phone) = ? ORDER BY created_at DESC")
            .all(clinicId, key);
        const live = rows.find((r) => r.status !== "cancelled") ?? null;
        return {
            id: live?.id ?? null,
            status: live?.status ?? null,
            start_at: live?.start_at ?? null,
            count: rows.length,
            attendance: live?.attendance_status ?? null,
        };
    }
    catch {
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
export function stripUnbackedActionClaim(reply, before, after, lang) {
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
const BARE_ACK = /^(?:no problem|no worries|sure|ok(?:ay)?|got it|noted|sounds good|تمام|مفيش مشكلة|مش مشكلة|حاضر|أوكي|اوكي|أوكيه|بالتأكيد|طبعا|تحت أمرك)[\s.!،…]*$/i;
/**
 * A doctor's name as an English reply can say it. Names are the clinic's own and are stored in
 * Arabic, so an English sentence either transliterates or leaves the name out (2026-12-13): an
 * Arabic name in an English sentence is the fault the patient reported.
 */
export function englishDoctorName(d) {
    const label = toEnglishDoctor(d.name, d.specialty);
    if (!/[\u0600-\u06FF]/.test(label))
        return label;
    const spec = (label.match(/\(([^)]+)\)/) ?? [])[1];
    return spec ? `our doctor (${spec})` : "our doctor";
}
/**
 * A turn may not end on a bare acknowledgement with nothing to do next (2026-12-13): a patient who
 * asked about the clinic got "No problem." and the conversation stopped. Only short filler replies
 * are rewritten, so informative answers keep their wording.
 */
export function ensureNextStep(reply, lang, opts = {}) {
    const trimmed = (reply ?? "").trim();
    // A confirmation is its own next step: never trade it for a generic question.
    if (opts.bookedThisTurn)
        return reply;
    if (!trimmed)
        return reply;
    if (/[?؟]/.test(trimmed))
        return reply;
    if (trimmed.length > 60)
        return reply;
    if (!BARE_ACK.test(trimmed))
        return reply;
    return lang === "en"
        ? "Sure. Would you like me to book you an appointment, or is there something else you'd like to know about the clinic?"
        : "تمام. تحب أحجزلك موعد، ولا عندك سؤال تاني عن العيادة؟";
}
/** Refusals of a doctor's name, in both languages. */
const DOCTOR_REFUSAL = /(?:isn'?t|is not|there is no|no)\s+(?:a\s+)?doctor\s+by\s+that\s+name|no doctor by that name|no doctor with that name|مفيش عندنا (?:دكتور|طبيب) بالاسم/i;
/**
 * A doctor the patient never named must not be refused (2026-12-13). The model can produce
 * «There isn't a doctor by that name here» for a question about the doctor, exactly as the engine's
 * named-doctor branch used to; when the patient gave no name, the clinic's real doctors are listed.
 */
export function stripUnaskedDoctorRefusal(reply, text, clinic, lang) {
    if (!DOCTOR_REFUSAL.test(reply))
        return reply;
    const tail = doctorMentionTail(text);
    const named = !!tail && !tailIsQuestionOrDescriptor(tail) && !namesConfiguredSpecialty(clinic, tail) && !tailNamesClinicDoctor(clinic, tail);
    if (named)
        return reply;
    const doctors = clinic.doctors ?? [];
    if (!doctors.length)
        return reply;
    const names = doctors
        .map((d) => (lang === "en" ? toEnglishDoctor(d.name, d.specialty) : d.specialty ? `${d.name} (${d.specialty})` : d.name))
        .join(lang === "en" ? ", " : "، ");
    return lang === "en"
        ? `${doctors.length > 1 ? "Our doctors are" : "Our doctor is"} ${names}. Would you like an appointment?`
        : `${doctors.length > 1 ? "الدكاترة عندنا" : "الدكتور عندنا"}: ${names}. تحب تحجز؟`;
}
/** Known facts win before the model can decide to hand a request to staff. */
/** A coverage question, in the words patients use for it (2026-12-16). One source, two callers. */
const COVERAGE_QUESTION = /\b(?:insurance|insurer|coverage|covered|co-?pay|medical aid)\b|\bcover(?:s|ed)?\s+(?:by|under|me|it)\b|\b(?:company|insurance|medical) card\b|تامين|تغطو|تغطي|كارنيه|كرنيه|بطاقه\s*(?:التامين|الشركه|الصحيه)/i;
/** A message that asks two things, split into the questions it asks (2026-12-16). */
function factQuestionClauses(text) {
    return String(text ?? "")
        .split(/\s+و(?=[\u0600-\u06FF])|\s+and\s+|[،,;؛]/i)
        .map((clause) => clause.trim())
        .filter((clause) => clause.length > 1);
}
/**
 * Two questions in one message are both answered (2026-12-16, speech item 3).
 *
 * The handler is a chain of answerers, and each one that speaks ends the turn, so the second
 * question in a sentence used to die at whichever answerer matched first: a price was lost behind an
 * address, a price behind the opening hours, and a price behind a coverage handoff. This pass
 * answers every question the message asks, in the order they were asked, and reports the parts it
 * could not answer from the clinic's own records so the caller can raise a row for each. A part with
 * no record carries the not-on-file line; the recorded parts are still answered.
 *
 * It returns null unless the message really asks two things and at least two of them have an answer,
 * so a single question keeps the path it had.
 */
function composeMultiQuestion(patientText, clinic, lang) {
    const clauses = factQuestionClauses(patientText);
    // A message can ask two things without a conjunction between them («الكشف بكام من غير تأمين؟»),
    // so a single clause is still examined for every kind of fact it carries.
    const scopes = clauses.length >= 2 ? clauses : [String(patientText ?? "")];
    const handoff = lang === "en"
        ? "I don't have that information on file. I've passed your question to the clinic team so they can reply here."
        : "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
    const answers = [];
    const unrecorded = [];
    // The same fact is one line, however many ways this pass finds it (2026-12-17, live: «السبت فاتحين؟»
    // went out twice, word for word). Opening hours are both a clinic fact and a facility subject, so
    // the hours sentence was pushed once by clinicHoursQuestion and again by recordedFacilityAnswer and
    // the composed reply printed it twice. A line already spoken is not spoken again.
    const say = (line) => {
        const text = String(line ?? "").trim();
        if (text && !answers.includes(text))
            answers.push(text);
    };
    for (const clause of scopes) {
        say(priceFactReply(clinic, clause, lang));
        say(addressFactReply(clinic, clause, lang));
        say(clinicHoursQuestion(clinic, clause, lang));
        for (const subject of facilitySubjectsIn(clause)) {
            const recorded = recordedFacilityAnswer(subject, clause, clinic);
            if (recorded)
                say(recorded);
            else {
                unrecorded.push(subject.id);
                say(handoff);
            }
        }
        if (COVERAGE_QUESTION.test(normalizeArabicLetters(clause))) {
            const recorded = matchLocalKnowledge(clause, clinic.id)?.trim();
            if (recorded && !isBareInformationDeadEnd(recorded))
                say(recorded);
            else {
                unrecorded.push("insurance");
                say(handoff);
            }
        }
    }
    if (answers.length < 2)
        return null;
    return { text: answers.join("\n"), unrecorded };
}
/** The price the clinic set for what the patient asked about, or null (2026-12-16). */
function priceFactReply(clinic, text, lang) {
    const t = normalizePriceText(text);
    if (priceQuestionAsked(t) && !haggleAsked(t) && !isCancelIntent(t) && !isRescheduleIntent(t)) {
        const facts = priceFacts(clinic);
        const priced = facts.filter(row => row.price !== null);
        const words = (value) => normalizePriceText(value).split(" ").filter(Boolean).map(word => word.replace(/^ال(?=.{3})/, ""));
        const input = new Set(words(t));
        const recordedMatches = facts.filter(row => words(row.label).every(w => input.has(w)));
        const strongest = Math.max(0, ...recordedMatches.map(row => words(row.label).length));
        const matched = recordedMatches.filter(row => words(row.label).length === strongest && row.price !== null);
        const consult = /\b(?:checkup|check up|consultation|exam|examination)\b|كشف|استشار/;
        // The filler a patient wraps a price question in is not a different question (2026-12-16,
        // verifier): «عايز أعرف سعر الكشف بالظبط» carried بالظبط, which was not on this list, so the
        // whole sentence failed the generic test and the price never came out.
        const genericWords = /^(?:بكام|بكم|كام|سعر|اسعار|تكلفه|كشف|استشاره|عندكم|عندكو|عايز|عاوز|اعرف|أعرف|لو|سمحت|خلاص|سيبك|هو|هي|من|فضلك|بالظبط|بالضبط|ظبط|اكيد|أكيد|بعد|اذنك|إذنك|how|much|is|are|a|an|the|your|you|checkup|check|up|consultation|exam|examination|cost|costs|charge|do|does|price|pricing|please|for|what|exactly|really|just|know|want|i|to)$/;
        const askingList = /(?:اسعار (?:كل |جميع )?الخدمات|قائمه الاسعار|\b(?:price list|list of prices|all prices)\b)/.test(t);
        const genericConsultation = [...input].every(w => genericWords.test(w));
        const consultRows = priced.filter(row => consult.test(normalizePriceText(row.label)));
        const recordedConsults = facts.filter(row => consult.test(normalizePriceText(row.label)));
        // «الكشف بكام من غير تأمين؟» is a price question with a coverage clause in it (2026-12-16,
        // verifier). The extra words used to fail the generic test, so the price never came out and the
        // coverage branch answered the whole turn. A named consult word plus a price ask is the consult
        // price, whatever else the sentence carries.
        const rows = strongest ? matched : askingList ? priced : genericConsultation || consult.test(t) ? consultRows : [];
        if (rows.length) {
            // The same fact reads the same way whichever sentence produced it (2026-12-16, verifier):
            // «الكشف بكام من غير تأمين؟» used to print the price-list label and amount while the plain
            // question printed a sentence. A single consult price is a sentence in both paths.
            const genericSingle = (genericConsultation || consult.test(t)) && !askingList && rows.length === 1 && recordedConsults.length <= 1;
            return rows.map(row => {
                const amount = lang === "en" ? `${row.price} ${row.currency}` : `${row.price} ${currencyAr(row.currency)}`;
                const label = genericSingle ? (lang === "en" ? "The checkup is" : "الكشف بـ") : `${row.label}:`;
                return `${label} ${amount}.`;
            }).join("\n");
        }
        // An unrecorded price stays on the existing clinic-team path, never quote another service.
        // A question such as “how many doctors?” was not a price question to start with.
    }
    return null;
}
/** The clinic's address, when the address is what was asked for (2026-12-16). */
function addressFactReply(clinic, text, lang) {
    const t = normalizePriceText(text);
    // «العنوان فين؟» puts the question word after the noun (2026-12-16): the pattern below wants it
    // first, so the address went unanswered in a sentence that also asked the price.
    if (/^(?:(?:وكمان|كمان|وأيضا|وايضا|also|and)\s+)?(?:(?:فين|وين|ايه)\s+)?(?:ال)?(?:عنوان|موقع)(?:\s+العياده|\s+العيادة)?(?:\s+(?:فين|وين|ايه))?\s*[؟?]?$/.test(t) &&
        !/(?:باركينج|باركينج|parking|directions|مواصلات)/i.test(t)) {
        const address = (lang === "en" ? clinic.address_en || clinic.address : clinic.address)?.trim();
        if (address)
            return lang === "en" ? `The clinic address is ${address}.` : `العنوان: ${address}.`;
    }
    // Presence, not a sentence shape (2026-12-16, verifier): «كمان العنوان بتاعكم ايه؟» and "Where are
    // you located?" name the address in ways no anchored pattern anticipated. If the message names the
    // address and is not asking about parking or directions, the address is the answer.
    if (/(?:^|\s)(?:ال)?(?:عنوان|موقع)(?:\s|$|[؟?])|\baddress\b|\blocated\b/i.test(t) &&
        !/(?:باركينج|باركنج|parking|directions|مواصلات)/i.test(t)) {
        const address = (lang === "en" ? clinic.address_en || clinic.address : clinic.address)?.trim();
        if (address)
            return lang === "en" ? `The clinic address is ${address}.` : `العنوان: ${address}.`;
    }
    if (/^(?:(?:فين|وين|ايه|ممكن|لو سمحت|عايز اعرف) )?(?:(?:عنوان|موقع)(?: العياده| العيادة)?|العياده فين|العيادة فين)|^(?:where (?:are you|is (?:the|your) clinic)|(?:what is |what s |can i get )?(?:the |your )?(?:clinic )?address|location)\b/.test(t) &&
        !/(?:باركينج|parking|directions|مواصلات)/i.test(t)) {
        const address = (lang === "en" ? clinic.address_en || clinic.address : clinic.address)?.trim();
        if (address)
            return lang === "en" ? `The clinic address is ${address}.` : `العنوان: ${address}.`;
    }
    return null;
}
/**
 * The name of the doctor, when the patient asks for it right after we named one (2026-12-17, live).
 * «مين الدكتور اللي موجود؟» then «اقصد اسمه ايه» is one question asked twice, and the second half
 * carries no doctor word at all, so it reached the model and came back as a time question.
 */
function doctorNameFollowUp(clinic, text, lastAssistant, lang) {
    const t = normalizeArabicLetters(text);
    const asksTheName = /(?:اسمه|اسمها|اسمو|اسمع|إسمه)\s*(?:ايه|إيه|ايوه|كده)?\s*[؟?]?$/i.test(t) ||
        /(?:اقصد|يعني|قصدى|قصدك)\s*(?:اسمه|اسمها)/i.test(t) ||
        /\b(?:what(?:'s| is) (?:his|her|the doctor(?:'s)?) name|his name|the doctor(?:'s)? name)\b/i.test(t);
    if (!asksTheName)
        return null;
    // A pronoun with no referent is an ambiguity, not a question to answer with a guess (2026-12-17,
    // verifier): after an address answer, «اقصد اسمه ايه» fell through to the model and the patient was
    // offered a booking. The bot asks what «اسمه» means instead of inventing one, and never turns the
    // question into a booking offer.
    if (!/(?:الدكاترة عندنا|الدكاتره عندنا|Our doctors:|الدكتور المتاح|الدكتور هو|The doctor is|the doctor available)/i.test(String(lastAssistant ?? ""))) {
        return lang === "en"
            ? "Sorry, I'm not sure who «his name» refers to. Do you mean the doctor's name?"
            : "معلش، مش واضح لي تقصد مين بـ«اسمه». تقصد اسم الدكتور؟";
    }
    const doctors = (clinic.doctors ?? []).filter((d) => d?.name?.trim());
    if (!doctors.length)
        return null;
    const named = (d) => lang === "en"
        ? d.specialty ? `${toEnglishDoctor(d.name, d.specialty ?? undefined)} (${d.specialty})` : toEnglishDoctor(d.name, d.specialty ?? undefined)
        : d.specialty ? `${d.name} (${d.specialty})` : d.name;
    if (doctors.length === 1) {
        return lang === "en" ? `The doctor is ${named(doctors[0])}.` : `الدكتور هو ${named(doctors[0])}.`;
    }
    const names = doctors.map(named).join(lang === "en" ? ", " : "، ");
    return lang === "en" ? `Our doctors: ${names}.` : `الدكاترة عندنا: ${names}.`;
}
/**
 * Does the patient want to know about the clinic before booking? (2026-12-17 live)
 *
 * «عاوز اعرف التفاصيل عشان احجز» was answered with a slot list for the nearest Saturday: the
 * booking verb at the end was read as the whole message, and the request for details was dropped.
 * A patient asking what the clinic offers is asking a question, not choosing a time.
 */
function asksForClinicDetails(text) {
    const t = String(text ?? "");
    // «امسح بياناتي» carries the same noun as a details request and belongs to the deletion flow,
    // which has its own reply and its own row for the clinic (2026-12-17: the first version of this
    // rule swallowed six deletion cases and answered them with the clinic's address).
    if (isDataDeletionRequest(t))
        return false;
    const wantsToKnow = /(?:عايز|عاوز|عايزة|عاوزة|محتاج|محتاجة|حابب|حابة|أريد|اريد|ممكن|ينفع)\s*(?:أعرف|اعرف|أشوف|اشوف|أشوفه|اعرفه)/.test(t) ||
        /(?:التفاصيل|تفاصيل|معلومات|معلومة|معلومه|بيانات|\bdetails\b|\binformation\b)/i.test(t);
    return wantsToKnow;
}
/**
 * The clinic's own description, for a patient who asked for details rather than a time
 * (2026-12-17 live). Only recorded facts: services with their price when one is on file, the
 * doctor, the address, the hours. Nothing is invented, and a clinic with nothing recorded keeps
 * the path it had.
 */
function clinicDetailsReply(clinic, text, lang) {
    if (!asksForClinicDetails(text))
        return null;
    // A message that names a time or a day is a booking request with an aside, not a details request.
    if (namesClockTime(text) || namedWeekday(text) !== null)
        return null;
    const norm = (v) => normalizeArabicLetters(v);
    const priceOf = (name) => {
        const item = (clinic.price_list ?? []).find((p) => p?.service && name && norm(p.service).includes(norm(name)));
        return item && Number.isFinite(item.price) && item.price > 0 ? `${item.price} جنيه` : null;
    };
    const lines = [];
    const services = (clinic.services ?? []).filter((s) => s?.name?.trim());
    if (services.length) {
        const listed = services.slice(0, 6).map((s) => {
            const price = priceOf(s.name);
            return price ? `${s.name} (${price})` : s.name;
        });
        lines.push(lang === "en" ? `Services: ${listed.join(", ")}.` : `الخدمات: ${listed.join("، ")}.`);
    }
    const doctors = (clinic.doctors ?? []).filter((d) => d?.name?.trim());
    if (doctors.length) {
        const names = doctors.map((d) => lang === "en" ? toEnglishDoctor(d.name, d.specialty) : d.specialty ? `${d.name} (${d.specialty})` : d.name);
        lines.push(lang === "en" ? `Doctor: ${names.join(", ")}.` : `الدكتور: ${names.join("، ")}.`);
    }
    if (clinic.address?.trim()) {
        lines.push(lang === "en" ? `Address: ${clinic.address}.` : `العنوان: ${clinic.address}.`);
    }
    const hours = clinicHoursQuestion(clinic, lang === "en" ? "working hours" : "ساعات العمل", lang);
    if (hours)
        lines.push(hours);
    if (!lines.length)
        return null;
    // Only now, after the clinic has answered about itself, does the booking question make sense.
    const offer = lang === "en" ? "Which day would you like to book?" : "تحب أحجزلك في أنهي يوم؟";
    return `${lines.join("\n")}\n${offer}`;
}
function clinicFactReply(clinic, text, lang) {
    const t = normalizePriceText(text);
    const price = priceFactReply(clinic, text, lang);
    if (price)
        return price;
    const address = addressFactReply(clinic, text, lang);
    if (address)
        return address;
    const hours = clinicHoursQuestion(clinic, text, lang);
    if (hours)
        return hours;
    // A request for details, answered from the record before anything about times (2026-12-17 live).
    const details = clinicDetailsReply(clinic, text, lang);
    if (details)
        return details;
    // Presence, not a sentence shape (2026-12-16, verifier): «مين الأطباء اللي عندكم؟» and "Who are the
    // doctors there?" asked who the doctors are and were answered with a booking offer, because the
    // branch wanted the sentence to end at the noun. A message that names the doctors, and is not
    // asking to book one, gets the list.
    // A patient asking about one doctor is asking the same question (2026-12-17, live): «مين الدكتور
    // اللي موجود؟» named a single doctor, which the plural-only list missed, so the turn fell to the
    // model and came back as «تحب أنهي وقت؟». The singular is matched only in a question, so a
    // statement that mentions a doctor («الدكتور قالي») is not turned into a list.
    const pluralDoctor = /(?:الدكاتره|الدكاترة|الاطباء|الأطباء|اطباء|أطباء|\bdoctors?\b|\bphysicians?\b)/i.test(t);
    const singularDoctor = /(?:الدكتور|الطبيب|دكتور|طبيب|\bdoctor\b|\bphysician\b)/i.test(t);
    const questionShaped = /[؟?]/.test(t) || /\b(?:who|which|what)\b/i.test(t) || /(?:مين|ايه|إيه|كام|اسم)/.test(t);
    const namesDoctor = pluralDoctor || (singularDoctor && questionShaped);
    // A message reporting someone in trouble now is never answered with the doctors list (2026-12-25,
    // parent: "my son hit his head and needs a doctor" came back as "Our doctors: ..."). It belongs to
    // the emergency path.
    const emergencyReport = /(?:نازف|نزيف|بينزف|بيتنزف|بتنزف|حادثة|مغمى|إغماء|اغماء|مكسور|كسر|حرق|اتحرق|وقع|طاح|دماغه|راسه|اتعور|اتعورت|بلع|شرق|كتمة|مش قادر يتنفس|أتنفس|اتنفس|أخذ نفسي|اخد نفسي|أخد نفسي|مش قادر أخد نفس|مش قادر اخد نفس|نفسي واقف|نفسى واقف|ضيق نفس|فقد الوعي|bleeding|blood|accident|fell|fallen|fainted|unconscious|injured|burn|burned|swallowed|choking|head injury|hit (?:his|her|their) head|can't breathe|cannot breathe|trouble breathing)/iu.test(t);
    if (namesDoctor && !emergencyReport &&
        !/حجز|موعد|ميعاد|\b(?:book|booking|appointment|slot)\b/i.test(t)) {
        const doctors = clinic.doctors.filter(d => d?.name?.trim());
        if (!doctors.length)
            return null;
        const names = doctors.map(d => lang === "en" ? toEnglishDoctor(d.name, d.specialty) : d.specialty ? `${d.name} (${d.specialty})` : d.name);
        return lang === "en" ? `Our doctors: ${names.join(", ")}.` : `الدكاترة عندنا: ${names.join("، ")}.`;
    }
    return null;
}
/** Treatments patients ask for by name; when the clinic does not list one, it says so (2026-12-13). */
const UNOFFERED_TREATMENT_WORDS = /(تنظيف|جير|تبييض|حشو|خلع|تقويم|زرع|زراعه|عصب|جذور|تركيب|طقم|عدسات|فينير|هوليوود|اشعه|تحاليل|ليزر|فيلر|بوتوكس|تجميل|بلازما|شفط|تكميم|منظار|قسطره|غسيل كلوي|علاج طبيعي|تخدير|خياطه|جبس|cleaning|whitening|filling|extraction|braces|implant|root canal|veneer|crown|denture|x-?ray|laser|filler|botox)/i;
/** Does the patient's message ask for an appointment? Used only to word a refusal honestly. */
function looksLikeBookingRequest(text) {
    return /(احجز|أحجز|حجز|ميعاد|موعد|كشف|book|booking|appointment|reserve|slot)/i.test(text);
}
/** A request for a new slot, not a question about an existing booking or a policy. */
function requestsBookingOpenings(text) {
    if (namesClockTime(text) || appointmentTime(text) || isCancelIntent(text) ||
        isRescheduleIntent(text) || priceQuestionAsked(text))
        return false;
    // A request for details is a question about the clinic, not a choice of time (2026-12-17 live):
    // «عاوز اعرف التفاصيل عشان احجز» ends in a booking verb and was answered with a slot list.
    if (asksForClinicDetails(text) && namedWeekday(text) === null)
        return false;
    // A patient thinking out loud is not a booking request (2026-12-13): «انا مش عارف احجز ولا لا» was
    // answered with three times to choose from, which reads as the bot ignoring the hesitation.
    if (/(?:مش عارف|مش عارفه|مش متاكد|مش متأكد|ولا لا|محتار|محتاره|can'?t decide|not sure)/i.test(text))
        return false;
    const t = normalizeArabicLetters(text).toLowerCase();
    if (/(?:حجزي|موعدي|ميعادي|الحجز بتاعي|ما تحجز|مش عايز|لا تحجز|ساعات العمل|مواعيد العمل)|\b(?:my (?:booking|appointment)|don['’]t|do not|cannot|can['’]t|opening hours|working hours|how (?:do|can) i|what (?:is|are))\b/i.test(t))
        return false;
    // Compose intent from a booking verb, or an appointment noun plus a request cue. A bare
    // appointment noun is also a request, but mentioning one in a factual sentence is not.
    const ar = t.match(/[\p{Script=Arabic}]+/gu) ?? [];
    const en = t.match(/[a-z]+/g) ?? [];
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
export function doctorMentionTail(text) {
    const match = /(?:^|\s)(?:د\.?|(?:ال)?دكتور(?:ة|ه)?|(?:the\s+)?(?:dr\.?|doctor))\s+([A-Za-z\u0600-\u06FF][A-Za-z\u0600-\u06FF\s]{0,40})/i.exec(text);
    const tail = (match?.[1] ?? "").trim();
    return tail ? tail : null;
}
/** Is the word after "دكتور" a specialty the clinic actually lists? Then it is not a name. */
export function namesConfiguredSpecialty(clinic, tail) {
    // «في دكتور جلدية؟» — the question mark rode along on the specialty word, so a clinic that does
    // have a dermatologist answered "no such doctor or specialty" and listed her in the same
    // sentence (2026-12-12). Strip punctuation before comparing the word.
    const first = (tail.split(/\s+/)[0] ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
    if (!first)
        return false;
    const norm = (v) => v.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim();
    const target = norm(first);
    if (target.length < 2)
        return false;
    return (clinic.doctors ?? []).some((d) => {
        const specialty = norm(String(d.specialty ?? ""));
        if (!specialty)
            return false;
        return specialty.split(" ").some((word) => word === target || (target.length >= 3 && word.includes(target)));
    });
}
/**
 * Words that follow «دكتور» in a question or a description, never in a doctor's name
 * (2026-12-12). The named-doctor branch read the whole tail as a surname, so a patient asking
 * «هو الدكتور ده اسمه ايه؟» was told «مفيش عندنا دكتور بالاسم ده», and a single-doctor clinic
 * said the same about its own doctor when asked «هو الدكتور سامي موجود؟».
 */
const NOT_A_NAME_WORDS = new Set([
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
function tailWords(tail) {
    return normalizeArabicLetters(tail)
        .toLowerCase()
        .replace(/ة/g, "ه")
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 0 && !TITLE_WORDS.has(w));
}
/** Is what follows «دكتور» a question or a description rather than a name? */
function tailIsQuestionOrDescriptor(tail) {
    return tailWords(tail).some((w) => NOT_A_NAME_WORDS.has(w) || NOT_A_NAME_WORDS.has(w.replace(/^(?:و|ف)/, "")));
}
/** Does the tail name a doctor this clinic actually has? */
function tailNamesClinicDoctor(clinic, tail) {
    const said = tailWords(tail);
    const saidText = said.join(" ");
    return (clinic.doctors ?? []).some((d) => {
        const words = tailWords(String(d?.name ?? ""));
        // Only the given name and the full name count. A shared particle like «عبد» is not enough:
        // «عايز دكتور محمود عبد العزيز» must not be read as the clinic's own «د. سامي عبد الله»
        // (2026-12-12).
        const given = words[0] ?? "";
        const byGiven = given.length >= 3 && said.includes(given);
        const byFull = words.length >= 2 && saidText.includes(words.join(" "));
        return byGiven || byFull;
    });
}
export function unknownDoctorMention(clinic, text) {
    if ((clinic.doctors ?? []).length < 2)
        return null;
    const tail = doctorMentionTail(text);
    // "عايز دكتور" with nothing after it, or "عايز دكتور أسنان": a request, not a name (2026-12-11).
    if (!tail)
        return null;
    // A question about the doctor («هو الدكتور ده اسمه ايه؟», "which doctor will I see?") is not a
    // patient naming someone the clinic does not have (2026-12-12).
    if (tailIsQuestionOrDescriptor(tail))
        return null;
    if (tailNamesClinicDoctor(clinic, tail))
        return null;
    if (namesConfiguredSpecialty(clinic, tail))
        return null;
    if (resolveDoctorName(clinic, text))
        return null;
    return text.slice(0, 80);
}
/**
 * A one-doctor clinic whose only doctor is not the one the patient named (2026-12-11). The booking
 * still goes to that doctor — there is nobody else — but the patient is told so and asked to
 * confirm, instead of being booked with someone they did not name and never hearing about it.
 */
export function onlyDoctorMismatch(clinic, text) {
    const doctors = clinic.doctors ?? [];
    if (doctors.length !== 1)
        return null;
    const only = doctors[0].name;
    const tail = doctorMentionTail(text);
    if (!tail)
        return null;
    // A question or a description after «دكتور» is not a patient naming another doctor
    // (2026-12-12): «هو الدكتور سامي موجود؟» was answered with the clinic's own doctor refused.
    if (tailIsQuestionOrDescriptor(tail))
        return null;
    if (tailNamesClinicDoctor(clinic, tail))
        return null;
    if (namesConfiguredSpecialty(clinic, tail))
        return null;
    const norm = (v) => v.toLowerCase().replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim();
    const mentioned = norm(tail);
    const mine = norm(only);
    if (!mentioned || !mine)
        return null;
    if (mine.includes(mentioned) || mentioned.includes(mine))
        return null;
    const mineWords = mine.split(" ").filter((w) => w.length >= 3);
    if (mineWords.length > 0 && mineWords.every((w) => mentioned.includes(w)))
        return null;
    return only;
}
/**
 * Specialties patients name without naming a doctor: "عايز دكتور أسنان", "عايزة دكتورة جلدية",
 * "عايز دكتور عيون" (2026-12-11). Without this list a specialty no doctor at the clinic happens to
 * have was read as a patient's name, and the answer was "we have no doctor by that name" — the
 * wrong sentence for a request the clinic could answer honestly.
 */
const SPECIALTY_WORDS = /^(?:عيون|عين|اسنان|جلديه|جلد|باطنه|اطفال|نسا|نساء|توليد|عظام|قلب|انف|اذن|مسالك|مخ|اعصاب|تجميل|اشعه|تحاليل|اورام|سكر|ضغط|هضمي|روماتيزم|صدر|كلي|كبد|تغذيه|نفسي|نفسيه|اسره|عام|طبيب|بيطري|تخدير|جراحه|مناعه|حساسيه|رمد|سمع|تخاطب|طبيعي|وراثه|اسنان|جهاز|dental|dentist|eyes?|ophthalmolog\w*|dermatolog\w*|pediatric\w*|cardio\w*|orthoped\w*|gynecolog\w*|internal|neurolog\w*|psychiatr\w*|nutrition\w*|general|ent|vet\w*|surg\w*|anesthe\w*|immunolog\w*|allerg\w*|physio\w*)$/i;
/**
 * A specialty the patient asked for that no doctor at this clinic covers, or null. The word is
 * returned so the answer can name it: a specialty is not a name, and saying so is not a refusal
 * of the patient's request.
 */
export function missingSpecialtyMention(clinic, text) {
    // A clinic with no doctors at all has its own answer for a booking request, and nothing to list.
    if ((clinic.doctors ?? []).length === 0)
        return null;
    const tail = doctorMentionTail(text);
    if (!tail)
        return null;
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
    if (!head)
        return null;
    // "جلدية" and "جلديه" are the same word written two ways; so are "أسنان" and "اسنان".
    const normalized = normalizeArabicLetters(head).toLowerCase().replace(/ة/g, "ه");
    // Only the list decides (2026-12-11). A shape rule — "ends in ـي, so it is a specialty" — read
    // Egyptian surnames (الشربيني، منصوري، البدري) as specialties and answered "we have no doctor
    // for الشربيني" while listing د. الشربيني in the same sentence.
    if (!SPECIALTY_WORDS.test(normalized))
        return null;
    if (namesConfiguredSpecialty(clinic, tail))
        return null;
    return word;
}
/**
 * The slot a bare "yes" books, or null (2026-12-11; rewritten 2026-12-15).
 *
 * A bare yes answers ONE option. Given a list it chooses nothing: a patient who was told 5:00, 6:00
 * and 6:30 were free, said "book it anyway" and then gave their name was written into 5:00, the
 * first of them, a time they never picked. So the yes books an offered time only when the engine
 * offered exactly one, and a list goes back to the patient as a question.
 */
export function bareYesPick(userText, offered, clinic, doctorName) {
    if (!isBareYes(userText))
        return null;
    const day = offered?.day;
    const times = offered?.times ?? [];
    if (times.length !== 1)
        return null;
    if (!day || !times[0])
        return null;
    const slot = slotAt(day, times[0], clinic);
    return revalidateSlot(slot, clinic, doctorName) ? slot : null;
}
/**
 * A bare number answering a numbered list names that time (2026-12-15).
 *
 * The live Arabic loop: «أيوه» → «تحب أنهي وقت؟» → «أيوه» → the same question. The engine now sends a
 * numbered list, and a patient who answers «2» has named the second time; that is a time the patient
 * wrote, so it is their choice.
 */
export function bareNumberPick(userText, offered, clinic, doctorName) {
    const said = normalizeArabicLetters(String(userText ?? "")).replace(/[.؟!،,]/gu, "").trim();
    const m = /^(?:رقم\s*)?([0-9٠-٩]{1,2})$/.exec(said);
    if (!m)
        return null;
    const n = Number(String(m[1]).replace(/[٠-٩]/gu, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))));
    const times = offered?.times ?? [];
    const day = offered?.day;
    if (!day || !Number.isFinite(n) || n < 1 || n > times.length)
        return null;
    const slot = slotAt(day, times[n - 1], clinic);
    return revalidateSlot(slot, clinic, doctorName) ? slot : null;
}
/** The slot that starts at `time` on `day`, with the clinic's own slot length. */
function slotAt(day, time, clinic) {
    const minutes = Number(clinic.slot_minutes) || 20;
    const [h, m] = String(time).split(":").map((v) => Number(v));
    const endTotal = h * 60 + m + minutes;
    const end = `${String(Math.floor(endTotal / 60)).padStart(2, "0")}:${String(endTotal % 60).padStart(2, "0")}`;
    return { start_at: `${day}T${time}:00`, end_at: `${day}T${end}:00` };
}
/**
 * The question a turn asks when the patient has not chosen a time yet (2026-12-15, final acceptance).
 *
 * A bare yes to a list, a name, or a model's own pick of the first alternative leaves the engine
 * with a slot and no choice behind it. Rather than write it, the turn asks which time — from the
 * times the engine actually put on the table, or the day's real openings around the one in hand.
 */
function askWhichTimeReply(clinic, slot, offered, doctorName, lang, numbered = false) {
    const day = offered?.day ?? (slot?.start_at ? String(slot.start_at).slice(0, 10) : null);
    let times = (offered?.times ?? []).slice(0, 3);
    if (!times.length && day) {
        const pool = listAvailableSlots(day, clinic, doctorName ?? null);
        const around = slot ? pool.filter((s) => s.start_at >= String(slot.start_at)) : pool;
        times = (around.length ? around : pool).slice(0, 3).map((s) => s.start_at.slice(11, 16));
    }
    const labels = times
        .map((t) => formatTime12h(`${day}T${t}:00`, lang))
        .join(lang === "en" ? ", " : "، ");
    if (!labels)
        return lang === "en" ? "Which day and time suit you?" : "تحب أنهي يوم والساعة؟";
    // A patient who has already answered this question with a yes needs a way to answer it without
    // writing a time (2026-12-15, live Arabic loop: «أيوه» → which time → «أيوه» → which time).
    if (numbered) {
        const lines = times.map((t, i) => `${i + 1}) ${formatTime12h(`${day}T${t}:00`, lang)}`).join("  ");
        return lang === "en"
            ? `I need one time written. Send the number: ${lines}`
            : `محتاج وقت واحد بالظبط. اكتبلي رقم الوقت: ${lines}`;
    }
    return lang === "en" ? `Which time suits you? I have ${labels}.` : `تحب أنهي وقت؟ عندي ${labels}.`;
}
/** Record the time the patient chose on the context the write will read (2026-12-15). */
function recordChoice(ctx, slot, message, source, viaList) {
    const said = String(message ?? "");
    const before = ctx.chosenSlot ?? null;
    // The recorder takes the patient's message for this turn and refuses anything it does not say
    // (2026-12-15). No message, no record: an empty message is a refusal, never a pass. "named" needs
    // the message to carry that clock time; "affirmed" needs the message to be an affirmation. The
    // model's own text is never evidence, and a caller holding a slot but no patient message is
    // untrusted input, not a choice.
    // A number the patient sends back answers the numbered list the engine printed, and that is the
    // patient naming a time (2026-12-15): the position has to point at this slot, or it is not evidence.
    const indexNamed = (() => {
        const times = viaList?.times ?? [];
        const m = /^(?:رقم\s*)?([0-9٠-٩]{1,2})$/.exec(normalizeArabicLetters(said).replace(/[.؟!،,]/gu, "").trim());
        if (!m || !times.length)
            return false;
        const n = Number(String(m[1]).replace(/[٠-٩]/gu, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))));
        return Number.isFinite(n) && n >= 1 && n <= times.length && times[n - 1] === String(slot.start_at).slice(11, 16);
    })();
    const namedHere = patientNamedThisClock(said, slot.start_at) || indexNamed;
    const affirmedHere = !!(isBareYes(said) || isJustATime(said) || namesClockTime(said) || isAffirmative(said));
    const ok = source === "named" ? namedHere : affirmedHere;
    if (!ok || !said.trim()) {
        choiceTrace("write-refused", {
            slot: slot.start_at,
            askedSource: source,
            message: said,
            reason: !said.trim()
                ? "no patient message for this turn"
                : source === "named"
                    ? "the message does not name that time"
                    : "the message is not an affirmation",
            recordBefore: before?.start_at ?? null,
        });
        return false;
    }
    ctx.chosenSlot = { start_at: slot.start_at, end_at: slot.end_at, source };
    choiceTrace("write", {
        slot: slot.start_at,
        source,
        from: indexNamed
            ? "the number in the list the patient was shown"
            : source === "named"
                ? "patient's words"
                : "affirmation of one offered time",
        message: said,
        recordBefore: before?.start_at ?? null,
    });
    return true;
}
/**
 * How to label a choice the flow has just accepted: keep `named` when the patient had already named
 * this time (the hold that survived a turn or a restart), otherwise read the message in hand.
 */
function choiceSourceKeeping(ctx, slot, message) {
    const rec = ctx.chosenSlot;
    if (rec && rec.start_at === slot.start_at)
        return rec.source;
    return choiceSourceFor(message, slot);
}
/** Every clock time a piece of text names, as HH:MM, in the order they appear. */
function clockTimesIn(text) {
    const seen = [];
    for (const m of String(text ?? "").matchAll(/(\d{1,2})\s*[:.]\s*(\d{2})/g)) {
        const hhmm = `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
        if (!seen.includes(hhmm))
            seen.push(hhmm);
    }
    return seen;
}
/**
 * Which slot a bare yes commits, and where that slot came from (2026-12-11; rewritten 2026-12-15).
 *
 * The bot can be asking the patient about exactly one slot — "أحجزلك الأحد 20 ديسمبر الساعة 10؟" —
 * or about a list it has just printed. Those are different questions and the answer must not be
 * taken from the wrong one: preferring the last recorded list booked 13 December when the bot had
 * asked about 20 December.
 *
 * A bare yes chooses nothing when the question was a list (2026-12-15, final acceptance): the live
 * failure had the bot print 5:00, 6:00 and 6:30, take "book it anyway", and write 5:00 — the first
 * of them. So the yes books a time only when the bot's own last message named exactly one, and a
 * list goes back to the patient as a question.
 */
export function bareYesChoice(state, proposedSlot, offered, clinic, doctorName, userText, lastBotText) {
    if (!isBareYes(userText))
        return null;
    const botTimes = clockTimesIn(lastBotText);
    // The bot printed several times: the yes did not choose among them, whatever is held (2026-12-15).
    const botPrintedAList = botTimes.length > 1;
    // Mid-flow the engine is asking about one slot — it printed it and is waiting for a yes. That
    // is the slot a yes means, whatever else it recorded later (2026-12-11). A slot is held and the
    // bot's last message printed no list at all: the same question, answered.
    if (!botPrintedAList && proposedSlot?.start_at) {
        const slot = { start_at: proposedSlot.start_at, end_at: proposedSlot.end_at ?? slotAt(String(proposedSlot.start_at).slice(0, 10), String(proposedSlot.start_at).slice(11, 16), clinic).end_at };
        return revalidateSlot(slot, clinic, doctorName) ? { slot, source: "confirmation" } : null;
    }
    // One time named in the bot's own last message is the one the yes means. The recorded list is only
    // a fallback — it may be older than the question in hand.
    if (botTimes.length === 1) {
        const botClock = botTimes[0];
        const day = offered?.day ?? (proposedSlot?.start_at ? String(proposedSlot.start_at).slice(0, 10) : null);
        if (day) {
            const slot = slotAt(day, botClock, clinic);
            if (revalidateSlot(slot, clinic, doctorName))
                return { slot, source: "offered" };
        }
    }
    const fromOffers = bareYesPick(userText, offered, clinic, doctorName);
    if (fromOffers)
        return { slot: fromOffers, source: "offered" };
    return null;
}
/**
 * What the engine keeps of a conversation across a restart (2026-12-11). One place, so the fields
 * written and the fields read back on resume cannot drift apart again.
 */
function persistConversation(phone, clinicId, conversation) {
    // Two invariants, enforced where every writer passes rather than in each reply path (2026-12-15,
    // verifier's Arabic runs). Both were language bugs: the English path satisfied them by accident
    // because its branches set the state and the day explicitly.
    //
    // 1. A conversation that holds a live offer list is choosing a time. The Arabic path printed lists
    //    and stayed in "welcome", so the state machine never entered the flow: three live Arabic runs,
    //    no booking, not one write or commit line.
    // 2. The list a patient is choosing from keeps its day until the patient names another day or asks
    //    what is free. It was jumping to today between turns, so the day a patient was choosing from
    //    was not the day the engine would have written.
    try {
        const prev = getConversationStateAnyForm(phone, clinicId)?.context;
        const list = conversation.context.offeredSlots;
        const said = String(conversation.context.lastRaw ?? "");
        const tz = getClinicById(clinicId)?.tz ?? "Africa/Cairo";
        const namesDay = !!parseTargetDate(said, tz)?.date || requestsBookingOpenings(said);
        if (list?.times?.length &&
            list.day &&
            prev?.offeredSlots?.day &&
            prev.offeredSlots.day !== list.day &&
            !namesDay) {
            conversation.context.offeredSlots = { day: prev.offeredSlots.day, times: list.times };
            choiceTrace("offer-day-kept", {
                where: "persist",
                kept: prev.offeredSlots.day,
                refused: list.day,
                // The times, not only the day: a frozen label over times computed for another day looks
                // right in the log and lies to the patient (2026-12-15).
                times: conversation.context.offeredSlots?.times ?? null,
                freeOnKept: (() => {
                    try {
                        const c = getClinicById(clinicId);
                        if (!c)
                            return null;
                        const free = new Set(listAvailableSlots(prev.offeredSlots.day, c, conversation.context.doctorName ?? null).map((x) => x.start_at.slice(11, 16)));
                        return (conversation.context.offeredSlots?.times ?? []).every((t) => free.has(t));
                    }
                    catch {
                        return null;
                    }
                })(),
                message: said,
            });
        }
        if (conversation.context.offeredSlots?.times?.length && conversation.state === "welcome") {
            conversation.setState("choosing_slot");
            choiceTrace("state-entered", { where: "persist", state: "choosing_slot", message: said });
        }
    }
    catch {
        /* an invariant never breaks a turn */
    }
    upsertConversationState(phone, {
        state: conversation.state,
        context: {
            name: conversation.context.name,
            doctorName: conversation.context.doctorName,
            proposedSlot: conversation.context.proposedSlot,
            // The time the patient chose, and how (2026-12-15). Without this line the record lives only
            // in the process: a restart, a resume, or the name given on the next turn found nothing to
            // write and the booking the patient had made was dropped.
            chosenSlot: conversation.context.chosenSlot,
            reason: conversation.context.reason,
            timeConfirmAsked: conversation.context.timeConfirmAsked,
            language: conversation.context.language,
            lastRefusalReason: conversation.context.lastRefusalReason,
            offeredSlots: conversation.context.offeredSlots,
            awaitingNameForSlot: conversation.context.awaitingNameForSlot,
            refusedAt: conversation.context.refusedAt,
            pendingRolledDate: conversation.context.pendingRolledDate,
            history: conversation.msgs ? conversation.msgs.map((m) => ({ role: m.role, content: m.content })) : [],
        },
    }, clinicId);
}
/**
 * The day the patient already chose in this conversation, as an ISO date in the clinic's timezone.
 * A follow-up like «خليها 9 الصبح» carries no day of its own, so the day has to come from the turn
 * that named it. Walks back over the patient's own messages only.
 */
export function carriedRequestDay(messages, tz, now = new Date(engineNowMs())) {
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
        if (/(?:النهارده|النهاردة|اليوم|today)/i.test(t))
            return todayStr;
    }
    return null;
}
export function detectTimeInquiry(text, clinic, tz, lang = "ar", 
/** The day the patient already chose earlier in this conversation ("بكرة" last turn). */
carriedDay = null, nowMs = engineNowMs()) {
    if (!text || text.length < 2)
        return null;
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
    const getP = (type) => nowParts.find((p) => p.type === type)?.value ?? "00";
    const nowHour = parseInt(getP("hour"), 10);
    const nowMinute = parseInt(getP("minute"), 10);
    const nowTime12h = formatTime12h(`${String(nowHour).padStart(2, "0")}:${String(nowMinute).padStart(2, "0")}`, lang);
    // 1. Check relative time requests: "بعد ساعتين", "بعد ساعة", "كمان ساعتين", "دلوقتي", "in 2 hours", "now"
    let relativeOffsetMinutes = null;
    let relativeDesc = "";
    if (/(?:بعد|كمان)\s*(?:ساعتين|ساعتين\s*كده)/i.test(t) ||
        /بعد\s*ساعتين/i.test(t) ||
        /in\s*2\s*hours/i.test(t)) {
        relativeOffsetMinutes = 120;
        relativeDesc = "بعد ساعتين";
    }
    else if (/(?:بعد|كمان)\s*(?:ساعة|ساعه)/i.test(t) ||
        /بعد\s*ساعة/i.test(t) ||
        /بعد\s*ساعه/i.test(t) ||
        /in\s*(?:1\s*hour|an\s*hour|one\s*hour)/i.test(t)) {
        relativeOffsetMinutes = 60;
        relativeDesc = "بعد ساعة";
    }
    else if (/(?:بعد|كمان)\s*(?:نص\s*ساعة|نصف\s*ساعة|نص\s*ساعه)/i.test(t) ||
        /in\s*half\s*an\s*hour/i.test(t)) {
        relativeOffsetMinutes = 30;
        relativeDesc = "بعد نصف ساعة";
    }
    else if (/(?:بعد|كمان)\s*(?:3|٣|تلات|ثلاث)\s*ساعات/i.test(t) ||
        /in\s*3\s*hours/i.test(t)) {
        relativeOffsetMinutes = 180;
        relativeDesc = "بعد 3 ساعات";
    }
    else if (/(?:دلوقتي|حالاً|حالا|ينفع\s*اجي\s*دلوقتي|ممكن\s*اجي\s*دلوقتي|عاوز\s*اجي\s*دلوقتي|right\s*now|now)/i.test(t)) {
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
        const targetTime12h = formatTime12h(`${String(targetH).padStart(2, "0")}:${String(targetM).padStart(2, "0")}`);
        const dayKey = WEEKDAY_KEYS[new Date(`${targetDate}T00:00:00Z`).getUTCDay()];
        const intervals = clinic.working_hours[dayKey] || [];
        const inInterval = intervals.some(([o, c]) => {
            const [oh, om] = o.split(":").map(Number);
            const [ch, cm] = c.split(":").map(Number);
            return targetMinutes >= oh * 60 + om && targetMinutes < ch * 60 + cm;
        });
        const hoursDisplay = intervals.length > 0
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
    const hasTimeKeyword = /(ساعة|ساعه|ميعاد|موعد|كشف|احجز|أحجز|ينفع|متاح|فاضي|الساعة|الساعه|خليها|\b\d{1,2}(?::\d{2})?\s*(?:ال)?(?:مساء|صباح|صباحا|الصبح|الظهر|العصر|بالليل|م|ص|am|pm)|بعد\s*الضهر|بعد\s*الظهر|book|schedule|appointment|time|slot|at\s+\d)/i.test(t);
    if (!hasTimeKeyword)
        return null;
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
    }
    else if (isDayAfter) {
        targetDate = new Date(todayDt.getTime() + 2 * 86400000).toISOString().slice(0, 10);
        targetDateLabel = "بعد غد";
    }
    else if (isTomorrow) {
        targetDate = new Date(todayDt.getTime() + 86400000).toISOString().slice(0, 10);
        targetDateLabel = "غداً";
    }
    // Extract hour & minute
    let hour = null;
    let minute = 0;
    // 1. Numeric match: "الساعه 6", "6:00", "6 مساء", "6م", "6 pm", "at 6"
    const numMatch = t.match(/(?:الساعة|الساعه|ساعه|at)?\s*(\d{1,2})(?::(\d{2}))?\s*(مساء|مساءً|صباحا|صباحاً|م|ص|بالليل|الصبح|الظهر|العصر|pm|am)?/i);
    if (numMatch && numMatch[1]) {
        const rawH = parseInt(numMatch[1], 10);
        if (rawH >= 1 && rawH <= 24) {
            hour = rawH;
            if (numMatch[2])
                minute = parseInt(numMatch[2], 10);
            const period = (numMatch[3] || "").toLowerCase();
            if (period.includes("م") ||
                period.includes("مساء") ||
                period.includes("ليل") ||
                period.includes("عصر") ||
                period.includes("pm")) {
                if (hour < 12)
                    hour += 12;
            }
            else if (period.includes("ص") || period.includes("صباح") || period.includes("am")) {
                if (hour === 12)
                    hour = 0;
            }
        }
    }
    // 2. Arabic words for numbers: ستة, سبعة, تمانية, تسعة, عشرة, حداشر, تناشر, واحدة, اتنين, تلاتة, اربعة, خمسة
    if (hour === null) {
        const wordNums = {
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
    if (hour === null || hour < 0 || hour > 24)
        return null;
    // Modifiers: ونص, وربع, وثلث
    if (minute === 0) {
        if (t.includes("ونص") || t.includes("ونصف"))
            minute = 30;
        else if (t.includes("وثلث") || t.includes("وتلت"))
            minute = 20;
        else if (t.includes("وربع"))
            minute = 15;
    }
    const dayKey = WEEKDAY_KEYS[new Date(`${targetDate}T00:00:00Z`).getUTCDay()];
    const intervals = clinic.working_hours[dayKey] || [];
    // Infer PM if ambiguous (e.g. "6" when clinic is open 17:00-21:00)
    if (hour <= 12) {
        const openH = intervals.map(([o, c]) => [
            parseInt(o.split(":")[0], 10),
            parseInt(c.split(":")[0], 10),
        ]);
        const inAm = openH.some(([o, c]) => hour >= o && hour < c);
        const inPm = openH.some(([o, c]) => hour + 12 >= o && hour + 12 < c);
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
    const hoursDisplay = intervals.length > 0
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
function eventClinicId(msg) {
    return msg.clinic_id ?? 0;
}
/**
 * A patient message that produced no reply must never disappear. It becomes a dashboard
 * notification staff can act on, whether the cause was a takeover or a bot failure.
 */
/** SQLITE_BUSY / SQLITE_LOCKED: another writer held the shared database. */
function isBusyDatabaseError(err) {
    const code = sqliteCodeOf(err);
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED")
        return true;
    return /database is locked|database table is locked/i.test(String(err?.message ?? ""));
}
function sqliteCodeOf(err) {
    return err?.code;
}
function recordSilentMessage(msg, kind, text, botReply = null) {
    const clinicId = eventClinicId(msg);
    const phone = msg.phone.replace(/@.*$/, "");
    let patientName = null;
    try {
        patientName = getCustomerByPhone(phone, clinicId)?.name ?? null;
    }
    catch {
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
async function sendClinicBookingAlert(clinic, appt) {
    const to = (process.env.CLINIC_ALERT_NUMBER ?? clinic.phone ?? "").trim();
    if (!to)
        return;
    const text = `حجز جديد: ${appt.name ?? "مريض"} · ${appt.doctor_name ?? ""} · ${appt.start_at ?? ""}`;
    try {
        const res = await gwFetch("/internal/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ clinicId: clinic.id, path: "booking_alert", phone: to, message: text }),
        });
        if (!res.ok) {
            logger.warn({ status: res.status }, "booking alert WhatsApp send failed (dashboard record kept)");
        }
    }
    catch (err) {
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
const wb = (source) => new RegExp(source
    .split("|")
    .map((alt) => {
    const startsLatin = /^[A-Za-z0-9]/.test(alt);
    const endsLatin = /[A-Za-z0-9]$/.test(alt);
    return `${startsLatin ? "(?<![\\p{L}])" : ""}(?:${alt})${endsLatin ? "(?![\\p{L}])" : ""}`;
})
    .join("|"), "iu");
const FACILITY_SUBJECTS = [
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
const IS_NO_ANSWER_RECORD = /(?:اسأل|إسأل|اسال|كلم|اتصل|راجع)\s*(?:في|ف|على|مع)?\s*(?:الاستقبال|الريسبشن|الاستعلامات)|ask (?:at )?(?:the )?(?:reception|front desk)|check with (?:the )?(?:reception|front desk)/i;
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
function recordedFacilityAnswer(subject, patientText, clinic) {
    if (!clinic)
        return null;
    if (subject.id === "hours") {
        // Opening hours are a field on the clinic, not a knowledge-base row.
        const lang = /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en";
        const hours = clinicHoursQuestion(clinic, patientText, lang);
        return hours && hours.trim() ? hours.trim() : null;
    }
    try {
        for (const row of listKnowledgeBase(clinic.id)) {
            const about = `${row.question_key} ${(row.keywords ?? []).join(" ")}`;
            if (!subject.re.test(about))
                continue;
            const answer = String(row.answer ?? "").trim();
            if (!answer)
                continue;
            if (IS_NO_ANSWER_RECORD.test(answer))
                return null;
            return answer;
        }
    }
    catch {
        return null;
    }
    return null;
}
/** Every facility subject the patient named, in list order, each one once. */
export function facilitySubjectsIn(patientText) {
    const text = String(patientText ?? "");
    if (!text.trim())
        return [];
    return FACILITY_SUBJECTS.filter((s) => s.re.test(text));
}
/** The first facility subject the patient named, if any. */
export function facilitySubjectIn(patientText) {
    return facilitySubjectsIn(patientText)[0] ?? null;
}
/**
 * What the DATABASE says this turn did, never what the reply says (2026-12-13). The reply is not
 * inspected at all: every attempt to read a booking or a facility claim out of free text either let
 * an invented fact through or shredded a good message, and a patient was sent the single word «فيه».
 */
export function engineActionLine(before, after, lang) {
    const en = lang === "en";
    const iso = after.start_at ?? before.start_at ?? "";
    const when = iso ? `${dateLabel(iso, lang)} ${en ? "at" : "الساعة"} ${formatTime12h(iso, lang)}` : "";
    const cancelledNow = !!after.id && after.id === before.id && after.status === "cancelled" && before.status !== "cancelled";
    if (cancelledNow) {
        return en
            ? `Done — I've cancelled your appointment for ${when}, and the slot is free again. If you'd rather move it than cancel, just say so.`
            : `تمام، ألغيت موعدك يوم ${when}، والوقت بقى متاح تاني. لو تحب تأجله بدل ما تلغيه قول لي.`;
    }
    const movedNow = !!after.id && !!before.id && after.id === before.id && before.start_at !== after.start_at && after.status !== "cancelled";
    if (movedNow) {
        return en ? `I moved your appointment to ${when}.` : `تم تغيير معادك إلى ${when}.`;
    }
    const createdNow = !!after.id && after.id !== before.id;
    if (createdNow) {
        return en ? `Your appointment is booked for ${when}.` : `تم حجز موعدك ${when}.`;
    }
    return null;
}
/**
 * The facility gate (2026-12-13, final). When the patient's message names a facility subject the
 * model's reply is DISCARDED and the engine composes the answer from things it owns: what the
 * database says this turn did, and the clinic's own record. Nothing from the model's text survives
 * that turn — no cutting, no stripping, no phrase lists.
 *
 * The cost, accepted: in that one case the reply is plain rather than conversational. A clinic's
 * factual answer delivered plainly beats a chatty sentence that invents, or one that gets shredded.
 */
export function guardFacilityReply(patientText, reply, clinic, ctx) {
    const subjects = facilitySubjectsIn(patientText);
    if (subjects.length === 0)
        return { action: "pass" };
    const lang = ctx?.lang ?? (/[\u0600-\u06FF]/.test(String(patientText ?? "")) ? "ar" : "en");
    const handoffLine = lang === "en"
        ? "I don't have that information on file. I've passed your question to the clinic team so they can reply here."
        : "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
    const actionLine = ctx ? engineActionLine(ctx.before, ctx.after, lang) : null;
    // Every subject the patient named is answered, each with its own record or its own handoff: two
    // questions in one message used to get one answer and one row at most (2026-12-13).
    const answers = [];
    const unrecorded = [];
    for (const subject of subjects) {
        const recorded = recordedFacilityAnswer(subject, String(patientText ?? ""), clinic);
        if (recorded)
            answers.push(recorded);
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
function answersFromRecord(reply, clinic) {
    const text = String(reply ?? "");
    if (!text)
        return false;
    if (text.length > 200)
        return true;
    // Already a handoff (the outage retry, the insurance path, an earlier pass of this guard): leave it.
    if (/(?:فريق العيادة|هيرد عليك|هيردوا عليك|رسالتك|clinic team|reply here)/i.test(text))
        return true;
    if (/\d+\s*(?:جنيه|EGP|LE\b)/i.test(text))
        return true;
    // Opening hours are a recorded fact. A clock time is NOT (2026-12-13): "AM"/"PM" used to count as
    // one, so an English reply that merely offered 10:00 AM was treated as recorded and the same
    // Arabic sentence was not — the two languages took opposite paths on the same request.
    if (/(?:بنفتح|بنقفل|بيفتح|open|close)/i.test(text))
        return true;
    if (clinic?.address && text.includes(String(clinic.address).slice(0, 12)))
        return true;
    if ((clinic?.doctors ?? []).some((d) => text.includes(d.name)))
        return true;
    if (/(?:تخصص|specialty|specialist|دكتور|doctor|طبيب)/i.test(text))
        return true;
    return false;
}
/**
 * Day expressions the parser does not resolve to a date (2026-12-13). «الأسبوع الجاي», «آخر الأسبوع»,
 * «بعد شهر», "next week" and "end of the week" all came back as today's slots, because a null parse
 * falls back to the day of the first offer. Asking which day is the honest answer. Breadth is safe
 * here: the branch only runs when the parser produced no date, so it cannot swallow a real one.
 */
const UNRESOLVED_DAY = /(?:الأسبوع|الاسبوع)\s+(?:ال)?(?:لي\s+)?(?:بعد\s+)?(?:ال)?(?:جاي|جاى|قادم|القادم)|(?:آخر|اخر|نهاية|نهايه)\s*(?:ال)?(?:أسبوع|اسبوع|شهر)|بعد\s*(?:شهر|أسبوع|اسبوع|كام يوم|كذا يوم|يومين|يوم|اسبوعين|أسبوعين)|(?:الشهر|شهر)\s+(?:ال)?(?:لي\s+)?(?:جاي|جاى|قادم|القادم)|الويك\s*إند|الويك\s*اند|weekend|next\s+(?:week|month)|this\s+weekend|end\s+of\s+the\s+(?:week|month)|in\s+a\s+(?:week|day|month)|in\s+(?:a\s+)?(?:two|three|four|few|couple(?:\s+of)?)\s+(?:weeks?|days?|months?)/i;
function asksAboutADay(text) {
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
function shouldAskWhichDay(patientText, reply, tz) {
    if (!asksAboutADay(patientText))
        return false;
    // The parser already resolved a day: nothing to ask.
    if (parseTargetDate(patientText, tz)?.date)
        return false;
    if (ASKS_A_PRICE.test(patientText))
        return false;
    if (!OFFERS_TIMES.test(reply))
        return false;
    if (NAMES_A_DAY.test(reply))
        return false;
    return true;
}
/** The reply names a specific day, so the model did resolve something: leave it alone. */
const NAMES_A_DAY = /(?:السبت|الأحد|الاحد|الاتنين|الاثنين|الثلاث|الأربع|الاربع|الخميس|الجمعة|اليوم|بكرة|بكره|غدا|غداً|بعد\s*بكرة|saturday|sunday|monday|tuesday|wednesday|thursday|friday|today|tomorrow|\d{1,2}\s*(?:ديسمبر|يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|december|january|february|march|april|may|june|july|august|september|october|november))/i;
const ASK_WHICH_DAY = {
    en: "Which day do you mean? Tell me the day or the date and I'll show you the times.",
    ar: "تحب أنهي يوم بالظبط؟ قول لي اليوم أو التاريخ وأنا أقولك المواعيد المتاحة.",
};
function queueMissingInformation(msg, lang) {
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
            // A row for this patient from this turn already carries the question to staff: the handoff a
            // moment ago counts, whatever spelling of the number it stored (2026-12-20, live: the tool's
            // row was @lid and this gate wrote a second bare-number row one second later).
            if (hasNotificationRowFor(clinicId, msg.phone, new Date(Date.now() - 60_000).toISOString(), String(msg.msgText ?? "")))
                return true;
            return !!getDbInstance()
                .prepare("SELECT 1 AS one FROM notification WHERE clinic_id = ? AND phone = ? AND message = ? AND created_at >= ? LIMIT 1")
                .get(clinicId, msg.phone.replace(/@.*$/, ""), String(msg.msgText ?? "").slice(0, 500), new Date(Date.now() - 10 * 60_000).toISOString());
        }
        catch {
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
    if (queued !== null)
        return reply;
    journalSkippedTurn({ clinic_id: clinicId, phone: msg.phone.replace(/@.*$/, ""), reason: "skipped",
        text: String(msg.msgText ?? "").slice(0, 500) });
    return lang === "en" ? "I can't confirm that or reach the clinic team right now. Could you try again shortly?"
        : "مقدرش أأكد المعلومة أو أوصل سؤالك لفريق العيادة دلوقتي. ممكن تبعت السؤال تاني بعد شوية؟";
}
/** How many notification rows this clinic has, so a turn never queues the same question twice. */
function clinicNotificationCount(clinicId) {
    try {
        const row = getDbInstance().prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinicId);
        return Number(row?.n ?? -1);
    }
    catch {
        return -1;
    }
}
/**
 * A message can ask about a facility and ask to book in the same breath (2026-12-13):
 * «فيه باركنج؟ وعايز أحجز بكرة الساعة ١٠:٣٠» reached the facility gate, the gate answered the parking
 * question, and the booking half was silently dropped — the patient thinks they may have booked.
 * The booking clause is carried out by the normal flow; the facility clause is answered by the gate.
 */
function splitFacilityClauses(text) {
    const source = String(text ?? "");
    const subject = facilitySubjectIn(source);
    if (!subject)
        return { booking: source, facility: false };
    if (!/(?:أحجز|احجز|حجز|book)/i.test(source))
        return { booking: source, facility: true };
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
/**
 * An hour with no am/pm is ambiguous, not absent (2026-12-15, parent). «Can I book tomorrow at 5?» was
 * answered with the morning's first three times: the engine read the bare 5 as 05:00 and then replaced
 * it. The same message in Arabic («الساعة 5») has the same problem, so the detection lives here once
 * for both languages and the caller asks which half of the day.
 */
function ambiguousHour(text) {
    const digits = String(text ?? "").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
    if (/(الصبح|صباح\S*|العصر|الظهر|الضهر|بالليل|بالعشية|المغرب|مساء\S*|am|pm)/i.test(digits))
        return null;
    const m = digits.match(/(\d{1,2})(?::(\d{2}))?/);
    if (!m)
        return null;
    const hour = Number(m[1]);
    return hour >= 1 && hour <= 12 ? hour : null;
}
export function statedClockTime(text) {
    if (!namesClockTime(text))
        return null;
    const digits = String(text).replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
    // A time with a colon or a period word wins over a bare number: «Monday 14 December at 6:00 PM»
    // was read as 14:00, because the day of the month came first (2026-12-13 live).
    const periodWords = "(الصبح|صباح\\S*|العصر|الظهر|الضهر|بالليل|بالعشية|المغرب|مساء\\S*|am|pm)";
    const withColon = digits.match(new RegExp(`(\\d{1,2}):(\\d{2})\\s*${periodWords}?`, "i"));
    // «3 بعد الضهر» is three in the afternoon, not three in the morning (2026-12-16): the period word
    // may be preceded by «بعد», and without that the hour was read as 03:00, so the accepted time was
    // never recorded as the patient's choice and the name turn asked for it again.
    const withPeriod = withColon ? null : digits.match(new RegExp(`(\\d{1,2})\\s*(?:بعد\\s*)?${periodWords}`, "i"));
    const bare = withColon || withPeriod ? null : digits.match(/(\d{1,2})(?::(\d{2}))?/i);
    if (!withColon && !withPeriod && !bare)
        return null;
    let hour;
    let minute;
    let period;
    if (withColon) {
        hour = Number(withColon[1]);
        minute = Number(withColon[2]);
        period = (withColon[3] ?? "").toLowerCase();
    }
    else if (withPeriod) {
        hour = Number(withPeriod[1]);
        minute = 0;
        period = (withPeriod[2] ?? "").toLowerCase();
    }
    else {
        hour = Number(bare[1]);
        minute = Number(bare[2] ?? "0");
        period = "";
    }
    if (/مساء|العصر|الضهر|الظهر|بالليل|بالعشية|المغرب|pm/.test(period) && hour < 12)
        hour += 12;
    if (/الصبح|صباح|am/.test(period) && hour === 12)
        hour = 0;
    if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59))
        return null;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
/**
 * The same words, made new. Used by every reply path that can return a fixed line, including the
 * early returns that skip the main duplicate check (2026-12-14: «؟» then «.» produced the same
 * handoff promise twice, verbatim).
 */
function freshLine(line, previous, lang) {
    if (!previous || line.trim() !== String(previous).trim())
        return line;
    return lang === "en" ? `To be clear: ${line}` : `معلش، أوضح تاني: ${line}`;
}
/**
 * Does the patient name a day? «بكرة», «الخميس», «23 ديسمبر», «2026-12-23».
 *
 * A booking request that names a day but no clock time must not be answered with "which day and
 * time?" — the day is right there in the message (2026-12-14: «عايز أحجز يوم 8 ديسمبر أو 23 ديسمبر»
 * was answered "تمام، تحب أنهي يوم والساعة؟", which named neither day).
 */
const NAMED_DAY = /(?:بكرة|بكره|غدا|غداً|اليوم|بعد بكرة|بعد بكره|tomorrow|today|sunday|monday|tuesday|wednesday|thursday|friday|saturday|january|february|march|april|may|june|july|august|september|october|november|december|الاحد|الاتنين|الاثنين|الثلاث|الاربع|الخميس|الجمعه|السبت|يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر)/iu;
function namesDay(text) {
    const t = normalizeArabicLetters(text);
    if (NAMED_DAY.test(t))
        return true;
    return /\d{1,2}\s*(?:\/|-)\s*\d{1,2}/.test(t);
}
/**
 * A time the engine has just told the patient is available is held for the booking attempt, whether
 * or not the reply asked for the name (2026-12-13 live). The hold used to exist only alongside a name
 * ask, so a reply like «الموعد ده متاح.» left the patient's next answer — their name — with nothing
 * to book against, and the patient was asked to say "yes" to a time they had already given.
 */
function holdAffirmedSlot(phone, clinicId, patientText, reply) {
    try {
        if (typeof reply !== "string" || !reply)
            return;
        if (!/(?:متاح|available)/iu.test(reply))
            return;
        const clock = statedClockTime(patientText);
        if (!clock)
            return;
        const row = getConversationState(phone, clinicId);
        if (!row)
            return;
        const ctx = (row.context ?? {});
        // "Awaiting a name AND a slot is held" is the case that stands aside. Awaiting a name with no slot
        // held is exactly when the engine should establish one from what the patient just said
        // (2026-12-13: a patient who named a time while the provider was down lost the booking).
        if (ctx.proposedSlot || ctx.awaitingServiceForSlot)
            return;
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return;
        // The day the patient is talking about, whatever form the engine named it in: their own words
        // first, then the day of the recorded offer, then the day named anywhere in the last few turns —
        // a reply that names a RANGE («open tomorrow from 9 to 10») leaves no offered day behind, and the
        // English path fell back to today because of it (2026-12-13).
        const dayFromHistory = (() => {
            const history = (ctx.history ?? []).slice(-8);
            const englishDay = (text) => {
                const t = String(text ?? "");
                const today = todayInZone(clinic.tz);
                if (/\btomorrow\b/i.test(t)) {
                    return new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
                }
                if (/\btoday\b/i.test(t))
                    return today;
                return null;
            };
            for (let i = history.length - 1; i >= 0; i -= 1) {
                const content = String(history[i]?.content ?? "");
                const named = parseTargetDate(content, clinic.tz)?.date ?? englishDay(content);
                if (named)
                    return named;
            }
            return parseTargetDate(String(reply ?? ""), clinic.tz)?.date ?? englishDay(String(reply ?? ""));
        })();
        const day = parseTargetDate(patientText, clinic.tz)?.date ?? ctx.offeredSlots?.day ?? dayFromHistory;
        if (!day)
            return;
        const slot = slotAt(day, clock, clinic);
        // A time this conversation already refused is never held (2026-12-15): the hold is what a later
        // turn books, and «مش متاح» contains «متاح», so a refusal used to hold the very time it refused.
        if (ctx.refusedAt?.includes(slot.start_at))
            return;
        const held = getActiveAppointmentByPhone(phone, clinicId);
        if (held && held.start_at === slot.start_at)
            return;
        if (!revalidateSlot(slot, clinic, ctx.doctorName ?? null))
            return;
        ctx.proposedSlot = slot;
        // The patient named this time themselves, so it is their choice (2026-12-15).
        recordChoice(ctx, slot, patientText, "named");
        upsertConversationState(phone, { state: row.state, context: ctx }, clinicId);
    }
    catch {
        // A hold is an optimisation for the next turn, never a reason to fail this one.
    }
}
/**
 * The line that puts a held time back to the patient (2026-12-15).
 *
 * A held time is not a chosen one: this line used to say «إنت طلبت 5:00 مساءً» for a time the model
 * proposed, and a clinic reading the transcript would believe the patient picked it. It only says
 * the patient asked for it when the record says they named it.
 */
function heldTimeAsk(held, lang, ctx) {
    const at = typeof held === "string" ? held : held.start_at;
    const t = formatTime12h(at, lang);
    const theirs = !!ctx?.chosenSlot && ctx.chosenSlot.start_at === at && ctx.chosenSlot.source === "named";
    if (lang === "en") {
        return theirs
            ? `You asked for ${t}. Shall I confirm that time? What name shall I put on the booking?`
            : `The nearest time I have is ${t}. Shall I book it? What name shall I put on the booking?`;
    }
    return theirs
        ? `إنت طلبت ${t}. أأكدهولك؟ وأحطه باسم مين؟`
        : `أقرب ميعاد متاح عندي ${t}. أحجزهولك؟ وأحطه باسم مين؟`;
}
/** The line the engine sends when the model itself could not answer. */
function isTransientReply(reply, lang) {
    if (typeof reply !== "string")
        return false;
    const text = reply.trim();
    // The honest retry line a provider glitch now answers with (2026-12-15), and the older promise
    // line, so a model-down booking is still served whichever spelling came back.
    return text === transientReply(lang).trim() || /حدث خطأ مؤقت|Something went wrong on my side/.test(text);
}
/**
 * A booking request that names a time is served even when the model is down (2026-12-13). The patient
 * gave the engine everything it needs — a day and a clock time — and a provider 429 is our problem,
 * not theirs. The slot is held and the engine asks for the name in its own words, so the next turn
 * commits. Anything else keeps the handoff line: a question still needs a person.
 */
async function serveBookingRequestWhileModelDown(msg, reply) {
    try {
        const text = String(msg.msgText ?? "");
        const lang = /[\u0600-\u06FF]/.test(text) ? "ar" : "en";
        if (!isTransientReply(reply, lang))
            return reply;
        // The name that answers the engine's own question, while the model is down: the slot is held, so
        // the booking is written here rather than left to a model that is not answering (2026-12-13).
        {
            const downClinic = getClinicById(eventClinicId(msg));
            const downRow = getConversationState(msg.phone, eventClinicId(msg));
            const downCtx = (downRow?.context ?? {});
            // The time the patient named earlier in this conversation: the session a failed turn leaves
            // behind does not always carry the hold, and the history still has what they asked for
            // (2026-12-13: «I want to book tomorrow at 5:30 PM» then the provider 429s, then the name).
            const fromHistory = (() => {
                if (!downClinic)
                    return null;
                const history = (downCtx.history ?? []).slice(-8);
                for (let i = history.length - 1; i >= 0; i -= 1) {
                    const said = String(history[i]?.content ?? "");
                    const clock = statedClockTime(said);
                    if (!clock)
                        continue;
                    const day = parseTargetDate(said, downClinic.tz)?.date ?? todayInZone(downClinic.tz);
                    const candidate = slotAt(day, clock, downClinic);
                    if (revalidateSlot(candidate, downClinic, downCtx.doctorName ?? null))
                        return candidate;
                }
                return null;
            })();
            const slotToBook = downCtx.proposedSlot ?? fromHistory;
            if (downClinic &&
                slotToBook &&
                !getActiveAppointmentByPhone(msg.phone, eventClinicId(msg)) &&
                isValidPatientName(text.trim()) &&
                !namesClockTime(text) &&
                !isBareYes(text)) {
                const context = {
                    ...(downRow?.context ?? {}),
                    name: text.trim(),
                    proposedSlot: slotToBook,
                };
                // The choice the flow recorded survives the failed turn with it, and it is the only ground
                // for this write (2026-12-15): a time the patient named on an earlier turn is recorded on
                // that turn, not here, and this branch never records one itself.
                await commitBooking(msg.phone, context, downClinic);
                const appt = getActiveAppointmentByPhone(msg.phone, eventClinicId(msg));
                upsertConversationState(msg.phone, { state: "done", context: { ...context, proposedSlot: undefined } }, eventClinicId(msg));
                const header = bookingDoneHeader(context, lang);
                return appt ? ensureConfirmationDetails(header, appt, downClinic, lang) : header;
            }
        }
        // The patient's own words are authoritative even when the model failed (2026-12-15). A time they
        // name that the engine had offered is held and recorded as their choice; a message that names no
        // time holds nothing. The printed alternatives are never a source of a held time — that is how a
        // glitched choice turn became a booking at the first alternative.
        {
            const clinicId = eventClinicId(msg);
            const clinic = getClinicById(clinicId);
            const row = getConversationState(msg.phone, clinicId);
            const ctx = (row?.context ?? {});
            const clock = statedClockTime(text);
            const day = ctx.offeredSlots?.day ?? parseTargetDate(text, clinic?.tz ?? "Africa/Cairo")?.date ?? null;
            if (clinic && clock && day && (ctx.offeredSlots?.times ?? []).includes(clock)) {
                const slot = slotAt(day, clock, clinic);
                if (revalidateSlot(slot, clinic, ctx.doctorName ?? null)) {
                    ctx.proposedSlot = slot;
                    recordChoice(ctx, slot, text, "named");
                    upsertConversationState(msg.phone, { state: (row?.state ?? "choosing_slot"), context: ctx }, clinicId);
                }
            }
            else if (!clock && ctx.proposedSlot?.start_at && ctx.chosenSlot?.start_at !== ctx.proposedSlot.start_at) {
                // Nothing named, and the hold was never the patient's: drop it, so the name that follows
                // cannot complete a time the engine picked.
                ctx.proposedSlot = undefined;
                upsertConversationState(msg.phone, { state: (row?.state ?? "choosing_slot"), context: ctx }, clinicId);
            }
        }
        if (!/(?:احجز|أحجز|حجز|موعد|book|appointment)/iu.test(text))
            return reply;
        const clinicId = eventClinicId(msg);
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return reply;
        const clock = statedClockTime(text);
        if (!clock)
            return reply;
        const row = getConversationState(msg.phone, clinicId);
        const ctx = (row?.context ?? {});
        if (ctx.proposedSlot)
            return reply;
        const day = parseTargetDate(text, clinic.tz)?.date ?? ctx.offeredSlots?.day ?? todayInZone(clinic.tz);
        const slot = slotAt(day, clock, clinic);
        if (!revalidateSlot(slot, clinic, null))
            return reply;
        ctx.proposedSlot = slot;
        upsertConversationState(msg.phone, { state: (row?.state ?? "choosing_slot"), context: ctx }, clinicId);
        const label = dateLabel(day, lang);
        const time = formatTime12h(slot.start_at, lang);
        return lang === "en"
            ? `I have ${label} at ${time}. What name shall I put on the booking?`
            : `عندي ${label} الساعة ${time}. أحطه باسم مين؟`;
    }
    catch {
        return reply;
    }
}
/**
 * A patient who asks to book and names a time is served by the engine, whatever the model said
 * (2026-12-14, live on 011): «عاوز احجز كشف بكره الساعه 6 المغرب فاضي المعاد ده؟» came back as
 * "I passed your message to the clinic team" — the single most common thing a patient asks for,
 * turned into a handoff. This holds the time and asks for the name, or, when the time is gone,
 * offers the nearest times around it with the reason.
 *
 * Returns null when the message is not a booking request with a stated time, so the caller keeps
 * whatever it was doing.
 */
function holdStatedTimeForBooking(msg, text, lang) {
    try {
        if (!/(?:احجز|أحجز|حجز|موعد|معاد|ميعاد|book|appointment|slot)/iu.test(text))
            return null;
        const clock = statedClockTime(text);
        if (!clock) {
            // A booking request with no time gets a question, not three slots from a fixed list
            // (2026-12-14: «انا عاوز احجز كشف» was answered with 9:00, 9:20 and 9:40 out of nowhere).
            if (getActiveAppointmentByPhone(msg.phone, eventClinicId(msg)))
                return null;
            // A day is stated, so "which day?" is the wrong question: let the day-resolution path answer.
            if (namesDay(text))
                return null;
            // A time already on the table is what this request is about (2026-12-14): asking "which day
            // and time?" after the patient said «بكرة الساعة 6» throws away what he already chose.
            const held = getConversationState(msg.phone, eventClinicId(msg))?.context?.proposedSlot;
            if (held) {
                return heldTimeAsk(held.start_at, lang);
            }
            return lang === "en"
                ? "Sure — which day and time suit you?"
                : "تمام، تحب أنهي يوم والساعة؟";
        }
        const clinicId = eventClinicId(msg);
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return null;
        if (getActiveAppointmentByPhone(msg.phone, clinicId))
            return null;
        const row = getConversationState(msg.phone, clinicId);
        const ctx = (row?.context ?? {});
        const day = parseTargetDate(text, clinic.tz)?.date ?? ctx.offeredSlots?.day ?? todayInZone(clinic.tz);
        const slot = slotAt(day, clock, clinic);
        const label = dateLabel(day, lang);
        if (revalidateSlot(slot, clinic, ctx.doctorName ?? null)) {
            ctx.proposedSlot = slot;
            // A booking request that names a time is the patient choosing it (2026-12-15).
            recordChoice(ctx, slot, text, "named");
            upsertConversationState(msg.phone, { state: (row?.state ?? "choosing_slot"), context: ctx }, clinicId);
            const time = formatTime12h(slot.start_at, lang);
            return lang === "en"
                ? `I have ${label} at ${time}. What name shall I put on the booking?`
                : `عندي ${label} الساعة ${time}. أحطه باسم مين؟`;
        }
        // The time is taken or closed: say so, and offer the times nearest to it on that day — not the
        // morning's first three, which is what a patient who asked for 6 PM was shown (2026-12-14).
        const open = listAvailableSlots(day, clinic, ctx.doctorName ?? null);
        const minutes = (iso) => Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
        const wanted = minutes(slot.start_at);
        const nearest = [...open]
            .sort((a, b) => Math.abs(minutes(a.start_at) - wanted) - Math.abs(minutes(b.start_at) - wanted))
            .slice(0, 2)
            .sort((a, b) => a.start_at.localeCompare(b.start_at));
        if (nearest.length === 0) {
            return lang === "en"
                ? `${label} has no openings left. Which other day suits you?`
                : `${label} مفيش فيه مواعيد فاضية. تحب أنهي يوم تاني؟`;
        }
        const times = nearest.map((s) => formatTime12h(s.start_at, lang)).join(lang === "en" ? ", " : "، ");
        return lang === "en"
            ? `${label} at ${formatTime12h(slot.start_at, lang)} is not available. The nearest times I have are ${times}. Which one suits you?`
            : `${label} الساعة ${formatTime12h(slot.start_at, lang)} مش فاضي. أقرب مواعيد عندي: ${times}. أنهي واحد يناسبك؟`;
    }
    catch {
        return null;
    }
}
/**
 * A promise of a human, made certain: a row exists for it, or the sentence does not go out.
 *
 * The same rule as the guard inside the turn, applied at the very end where the reply is final, so
 * no later rewrite can slip a promise past it (2026-12-15, verifier: the English
 * "Dr. … will answer your medical questions at your visit" escaped about one run in eleven).
 */
/**
 * Does a notification row exist for this patient since `sinceIso`? The same patient can be stored as
 * «1234» or «1234@lid» depending on which path wrote the row, so both spellings are matched: a false
 * "promised without a row" next to a row that does exist teaches staff to ignore the queue
 * (2026-12-20, live: row 1 @lid, row 2 bare, one second apart).
 */
function hasNotificationRowFor(clinicId, phone, sinceIso, message) {
    const raw = String(phone ?? "");
    const bare = raw.replace(/@.*$/, "");
    if (!bare)
        return false;
    const withDomain = raw.includes("@") ? raw : `${bare}@lid`;
    const sameMessage = message === undefined ? "" : " AND message = ?";
    const params = [clinicId, sinceIso, bare, withDomain, bare];
    if (message !== undefined)
        params.push(message.slice(0, 500));
    const row = getDbInstance()
        .prepare(`SELECT 1 AS one FROM notification WHERE clinic_id = ? AND created_at >= ? AND (phone = ? OR phone = ? OR replace(phone, '@lid', '') = ?)${sameMessage} LIMIT 1`)
        .get(...params);
    return Boolean(row);
}
export function backPromiseWithRow(reply, msg, clinicId, patientText) {
    const phoneKey = String(msg.phone ?? "").replace(/@.*$/, "");
    try {
        const already = hasNotificationRowFor(clinicId, msg.phone, new Date(Date.now() - 60_000).toISOString());
        if (!already) {
            const written = createNotification({
                clinic_id: clinicId,
                kind: "skipped",
                phone: phoneKey,
                patient_name: null,
                message: String(patientText).slice(0, 500),
                bot_reply: reply,
                detail: { reason: "promise_without_row" },
            });
            if (written === null)
                throw new Error("notification row was not written");
            logger.info({ phone: maskPhone(phoneKey), clinic_id: clinicId }, "reply promised a staff follow-up — row written at the last gate");
        }
        return reply;
    }
    catch (err) {
        logger.warn({ err, phone: maskPhone(phoneKey), clinic_id: clinicId }, "could not back a staff-follow-up promise with a row — the promise is not sent");
        return /[\u0600-\u06FF]/.test(reply)
            ? "معلش، مقدرتش أوصل سؤالك لفريق العيادة دلوقتي. تحب أحاول تاني؟"
            : "Sorry — I couldn't reach the clinic team just now. Would you like me to try again?";
    }
}
/**
 * Is this message asking to book? The same test the rest of the engine uses — a booking verb, or the
 * explicit "I want to book" shapes — never a bare name, a «؟» or a «.» (2026-12-14, parent).
 */
function isBookingRequestText(text) {
    return /(?:احجز|أحجز|حجز|موعد|ميعاد|book|appointment|slot)/iu.test(text ?? "") || isFreshBookingIntent(text ?? "");
}
/** Chats whose turn tried to book without a name: the exit gate asks for it instead (2026-12-15). */
const nameNeededThisTurn = new Set();
/**
 * Record a time this conversation told the patient is not available (2026-12-15, parent).
 *
 * The refusal is decided here, in the engine, so it is recorded here rather than read back out of
 * the reply text. Once refused, the time is never held and never booked for the rest of the
 * conversation: the bot told the patient it is not available, and booking it afterwards is the
 * engine contradicting itself on the next turn.
 */
function noteRefusedSlot(conversation, slot) {
    try {
        const at = slot?.start_at;
        if (!at || !conversation)
            return;
        const ctx = conversation.context;
        const seen = Array.isArray(ctx.refusedAt) ? ctx.refusedAt : [];
        ctx.refusedAt = [...new Set([...seen, String(at)])].slice(-20);
        if (ctx.proposedSlot?.start_at === at)
            ctx.proposedSlot = undefined;
    }
    catch { }
}
/** Chats whose turn tried to write a time this conversation already refused: the exit gate says so. */
const refusedBookingThisTurn = new Map();
/**
 * Record that this chat owes a name before the held time can be booked (2026-12-15).
 *
 * The hold has to survive the turn: every path that reaches a commit without a name ends here, and
 * not all of them persist the conversation afterwards, so the slot and the question are written to
 * the database here. Without this the patient is asked for a name the engine has nothing to attach.
 */
function markNameOwed(phone, clinicId, slot) {
    try {
        // The turn's own conversation object is usually still in the session map, and the next turn
        // loads from there, not from the row: a hold written only to the database is a hold the name
        // turn never sees (2026-12-15 — the English name turn found nothing owed and booked nothing).
        for (const key of [sessionKey(clinicId, phone), sessionKey(clinicId, phone.replace(/@.*$/, ""))]) {
            const live = sessions.get(key);
            if (!live)
                continue;
            const liveCtx = live.context;
            liveCtx.proposedSlot = slot;
            liveCtx.awaitingNameForSlot = true;
            liveCtx.nameAskCount = 0;
        }
        const row = getConversationStateAnyForm(phone, clinicId);
        const context = { ...(row?.context ?? {}) };
        context.proposedSlot = slot;
        context.awaitingNameForSlot = true;
        context.nameAskCount = 0;
        upsertConversationState(phone, { state: (row?.state ?? "collecting_details"), context }, clinicId);
    }
    catch (err) {
        logger.warn({ err: err?.message }, "could not record that this chat owes a name");
    }
}
/** The last line each chat actually received, so the same sentence never arrives twice in a row. */
const lastSentLine = new Map();
/** The lines that promise a person will reply — the point at which a chat is handed to staff. */
const HANDOFF_PROMISE_TEXT = /فريق العيادة|clinic team|passed (?:your|this) (?:question|message)|someone will reply|هيرد عليك حد/i;
/** The class, not the phrase list (2026-12-15): a notifying verb plus contact aimed at the patient. */
const HANDOFF_PROMISE = { test: (text) => HANDOFF_PROMISE_TEXT.test(text) || claimsHumanFollowUp(text) };
/** A chat that has promised a human is inert: the held time and the name question are released,
 *  so nothing the patient types next can complete a booking behind the promise (2026-12-13). */
function clearHoldForHandoff(ctx) {
    const c = ctx;
    c.handedOff = true;
    c.proposedSlot = undefined;
    c.offeredSlots = undefined;
    c.awaitingNameForSlot = false;
    c.awaitingServiceForSlot = false;
    c.nameAskCount = 0;
}
/** Record that this conversation has told the patient a person will reply (2026-12-13). */
function markHandedOff(phone, clinicId) {
    try {
        const row = getConversationState(phone, clinicId);
        if (!row)
            return;
        const context = { ...(row.context ?? {}) };
        clearHoldForHandoff(context);
        upsertConversationState(phone, { state: row.state, context }, clinicId);
    }
    catch { }
}
async function handleTextMessage(msg, meta = {}) {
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
    let reply;
    // The slot the patient already chose, read before the turn can change anything: a ladder of other
    // openings later in the turn must not replace it (2026-12-15).
    // What the record holds at the START of the turn, before anything can be written: a hold or a choice
    // left behind two turns ago is exactly what the name turn would then write.
    try {
        const entryCtx = (getConversationStateAnyForm(msg.phone, eventClinicId(msg))?.context ?? {});
        choiceTraceTurnStart({
            phone: maskPhone(msg.phone),
            clinic: eventClinicId(msg),
            state: getConversationStateAnyForm(msg.phone, eventClinicId(msg))?.state ?? null,
            record: entryCtx.chosenSlot?.start_at ?? null,
            recordSource: entryCtx.chosenSlot?.source ?? null,
            held: entryCtx.proposedSlot?.start_at ?? null,
            offered: entryCtx.offeredSlots?.times ?? null,
            offeredDay: entryCtx.offeredSlots?.day ?? null,
            message: String(msg.msgText ?? ""),
        });
    }
    catch {
        /* a trace never breaks a turn */
    }
    const heldAtEntry = getConversationStateAnyForm(msg.phone, eventClinicId(msg))?.context?.proposedSlot;
    try {
        reply = await withLlmTurnBudget(() => handleTextMessageInner(msgForInner, meta));
    }
    catch (err) {
        if (err instanceof SlotChoiceRequiredError) {
            // The turn tried to write a time the patient never chose (2026-12-15, final acceptance).
            // Nothing was written; the patient is asked which time instead of being handed to staff.
            const lang = /[\u0600-\u06FF]/.test(String(msg.msgText ?? "")) ? "ar" : "en";
            let clinicForAsk = null;
            try {
                clinicForAsk = getClinicById(eventClinicId(msg));
            }
            catch {
                clinicForAsk = null;
            }
            logger.warn({ phone: maskPhone(msg.phone), slot: err.slot?.start_at }, "the turn refused to write a time nobody chose — asking which time");
            reply = clinicForAsk
                ? askWhichTimeReply(clinicForAsk, err.slot, err.offered, null, lang)
                : lang === "en"
                    ? "Which time suits you?"
                    : "تحب أنهي وقت؟";
        }
        else {
            logger.warn({ err: err?.message }, "the turn threw — answering with the handoff line");
            reply = transientReply(/[\u0600-\u06FF]/.test(String(msg.msgText ?? "")) ? "ar" : "en");
        }
    }
    if (!meta.engineAuthored) {
        holdAffirmedSlot(msg.phone, eventClinicId(msg), String(msgForInner.msgText ?? ""), reply);
        reply = (await serveBookingRequestWhileModelDown(msg, reply));
    }
    // A provider blip is not a handoff: the chat stays with the bot, and the model-down path may still
    // book a time the patient stated (2026-12-13).
    // A no-show turn must not contradict its own record, and must always offer to book again
    // (2026-12-13 live: one run said "there is no booking on file" on the very turn it marked the
    // appointment no_show, and two of three left the patient with nothing to do next).
    {
        const lang = /[\u0600-\u06FF]/.test(String(msg.msgText ?? "")) ? "ar" : "en";
        const markedNoShow = apptBeforeGate.attendance !== "no_show" &&
            snapshotAppointment(msg.phone, eventClinicId(msg)).attendance === "no_show";
        const saysNoBooking = /(?:مفيش موعد على الرقم ده|مفيش موعد على الرقم|no booking on file|no appointment on (?:this|that) number|there is no appointment)/iu.test(typeof reply === "string" ? reply : "");
        if (typeof reply === "string" && (markedNoShow || saysNoBooking || /(?:مجتش الموعد|مسجل إنك مجتش|not attending|marked you as not attending)/iu.test(reply))) {
            const acknowledge = lang === "en"
                ? "Thanks for letting me know — I've marked that appointment as not attended."
                : "شكراً إنك قلت لي، سجلت إنك مجتش الموعد.";
            const offer = lang === "en" ? "Would you like me to book you a new appointment?" : "تحب أحجزلك ميعاد جديد؟";
            // The engine composes this turn, the way it composes the facility answer: the model's own
            // sentence is kept only when it carries emergency advice, and the offer is always appended
            // (2026-12-13 live, second driver: 3 of 5 replies had no rebook offer, one of them telling the
            // patient no appointment was on file on the very turn the row was marked no_show).
            const keepable = typeof reply === "string" && !saysNoBooking && /(?:طوارئ|مستشفى|إسعاف|emergency|hospital|A&E)/iu.test(reply)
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
        // 2. The message says this is urgent (backstop, deliberately broad).
        const messageSaysUrgent = /(?:نازف|نزيف|بينزف|بيتنزف|بتنزف|وقع|طاح|اتزحلق|دماغه|دماغها|راسه|راسها|حرق|اتحرق|بلع|شرق|مش قادر يتنفس|أتنفس|اتنفس|أخذ نفسي|اخد نفسي|أخد نفسي|مش قادر أخد نفس|مش قادر اخد نفس|نفسي واقف|نفسى واقف|ضيق في النفس|كتمة|فقد الوعي|وجع|بيوجعني|بتوجعني|وجعت|ألم|وجعان|وجعانة|بيعور|بيعورني|بتعور|عور|مضروب|ملتهب|مكسور|كسر|ورم|منتفخ|تورم|سخونية|سخونه|حرارة|حشو وقع|حادثة|مش قادر آكل|مش قادر انام|مش قادر أنام|\b(?:broke|broken|pain|painful|hurt|hurts|hurting|ache|aching|bleeding|blood|swollen|swelling|fever|injured|injury|emergency|knocked out|can't eat|can't sleep|fell|fall|head injury|hit his head|hit her head|hit their head|burn|burned|swallowed|choking|can't breathe|cannot breathe|trouble breathing|unconscious|fainted)\b)/iu.test(patientText);
        // 3. Guards: a past injury and somebody else's pain are not this patient in pain — unless the
        // reply itself is about an emergency, in which case the reply wins.
        // A symptom that is still going on is not a past event, even when it started yesterday: «نازف من
        // امبارح» is a patient bleeding now (2026-12-15). An ongoing marker cancels the past-tense guard;
        // a finished injury ("I broke my arm last month") keeps it.
        const ongoing = /(?:بقالي|لسه|لسة|من امبارح|من امس|من أمس|من الصبح|لحد دلوقتي|من ساعة|من يومين|من اسبوع|من أسبوع|\bsince\b|\bfor (?:a|two|three|\d+)\s+(?:days?|hours?|weeks?))/iu.test(patientText);
        const pastTense = !ongoing &&
            /(?:امبارح|أمبارح|امس|أمس|الشهر اللي فات|الشهر الماضي|الأسبوع اللي فات|الاسبوع اللي فات|الأسبوع الماضي|الاسبوع الماضي|من سنة|من زمان|yesterday|last week|last month|a while ago|years ago)/iu.test(patientText);
        const thirdParty = /(?:صاحبي|صديقي|ابني|بنتي|والدتي|والدي|مراتي|جوزي|أخويا|اخويا|my friend|my son|my daughter|my wife|my husband|my mother|my father|my brother|my sister)/iu.test(patientText);
        // The reply wins only when it actually points at an emergency service. A reply that merely talks
        // about pain is not enough to make somebody else's toothache, or a gym injury last month, into
        // this patient's emergency (2026-12-13 live — those two wrote rows they should not have).
        // Urgency is a property of the patient's own message, never of the model's reply (2026-12-15,
        // verifier): a sensitive-teeth question tripped the urgent rule about one run in eleven because
        // the model's answer mentioned pain and an emergency room. What the patient said decides; what
        // the model wrote never does.
        // Somebody else's past injury is not this patient's emergency, but a parent bleeding now is, and a
        // receptionist must see it whoever the patient is (2026-12-24, parent). The Dec 15 rule narrows to
        // what it was protecting against: a hypothetical question («لو حد بيتنزف أعمل إيه؟»), an injury
        // that is already handled, and a third-party symptom that is not urgent.
        const thirdPartyEmergency = /(?:نازف|نزيف|بينزف|بيتنزف|بتنزف|حادثة|مغمى|إغماء|اغماء|مكسور|كسر|حرق|اتحرق|وقع|طاح|دماغه|راسه|اتعور|اتعورت|بلع|شرق|كتمة|مش قادر يتنفس|أتنفس|اتنفس|أخذ نفسي|اخد نفسي|أخد نفسي|مش قادر أخد نفس|مش قادر اخد نفس|نفسي واقف|نفسى واقف|مش قادر ياخد نفس|ضيق نفس|ضيق في النفس|فقد الوعي|bleeding|blood|accident|fell|fallen|fainted|unconscious|injured|burn|burned|swallowed|choking|head injury|hit (?:his|her|their) head|can't breathe|cannot breathe|trouble breathing)/iu.test(patientText);
        const hypothetical = /(?:^|[\s،,])(?:لو|إذا|اذا)[\s]|(?:أعمل|اعمل)\s+(?:إيه|ايه)|what (?:should|do|can) (?:i|we|one) do|what would you do/iu.test(patientText);
        const guarded = pastTense || hypothetical || (thirdParty && !thirdPartyEmergency);
        const urgent = !guarded && messageSaysUrgent;
        // A question about medicine is a medical question, not an emergency (2026-12-24, parent): the
        // patient asking «آخد مضاد حيوي؟» has a symptom, so the urgent path answers and acknowledges it,
        // but the queue row says what it is. Added at this caller, not in the shared writer, so no other
        // route's label moves. Bleeding or an accident in the same message keeps it an emergency.
        const asksForMedicine = /(?:مضاد حيوي|مضاد|دوا|دواء|مرهم|جرعة|جرعه|مسكن|بنادول|بروفين|روشتة|روشته|ينفع آخد|ينفع اخد|آخد ايه|اخد ايه|آخد إيه|antibiotic|medicine|medication|painkiller|pain killer|dose|dosage|prescription|should i take|can i take)/iu.test(patientText) &&
            !/(?:نازف|نزيف|بينزف|بتنزف|حادثة|إغماء|اغماء|مش قادر|bleeding|blood|accident|unconscious|fainted)/iu.test(patientText);
        // A medicine question with no bleeding is a medical question; anything else on this path is an
        // emergency and says so in the queue, not only in the JSON detail (2026-12-24, parent).
        // A true emergency - bleeding, a fall, a head injury, a burn, trouble breathing, someone who
        // fainted - is its own kind; ordinary pain keeps the row it had (2026-12-25, parent: a toothache is
        // not an A&E case, and it must still offer an appointment).
        const emergencyNow = thirdPartyEmergency;
        const notifKind = emergencyNow ? "emergency" : (asksForMedicine ? "medical_question" : "skipped");
        const notifReason = asksForMedicine ? "medical_question" : "urgent_symptom";
        if (urgent) {
            const phoneKey = canonicalPhone(String(msg.phone ?? ""));
            try {
                // The row for this message may already exist under another kind (a "complaint" written earlier
                // in the same turn). Mark THAT row urgent rather than writing a second one, so the urgent
                // signal is never silently swallowed by an earlier row (2026-12-15: real pain left a
                // complaint row and no urgent marker at all).
                const existing = getDbInstance()
                    .prepare("SELECT id FROM notification WHERE clinic_id = ? AND phone_key(phone) = phone_key(?) AND message = ? AND created_at >= ? ORDER BY id DESC LIMIT 1")
                    .get(eventClinicId(msg), phoneKey, patientText.slice(0, 500), new Date(Date.now() - 10 * 60_000).toISOString());
                // One message, one row (2026-12-13 live): the model failure had already written a "skipped"
                // row for this same message, so a pain message reached the clinic twice, once with no detail.
                getDbInstance()
                    .prepare("DELETE FROM notification WHERE clinic_id = ? AND phone_key(phone) = phone_key(?) AND kind = 'skipped' AND created_at >= ? AND (detail IS NULL OR detail NOT LIKE '%urgent_symptom%')")
                    .run(eventClinicId(msg), phoneKey, new Date(Date.now() - 60_000).toISOString());
                if (existing) {
                    getDbInstance()
                        .prepare("UPDATE notification SET kind = ?, detail = ? WHERE id = ?")
                        .run(notifKind, JSON.stringify({ reason: notifReason, signal: "message" }), existing.id);
                }
                else {
                    createNotification({
                        clinic_id: eventClinicId(msg),
                        kind: notifKind,
                        phone: String(msg.phone ?? "").replace(/@.*$/, ""),
                        message: patientText.slice(0, 500),
                        bot_reply: replyText || null,
                        detail: { reason: notifReason, signal: "message" },
                    });
                }
            }
            catch (err) {
                logger.warn({ err }, "urgent symptom could not be queued");
            }
            // 4. Every urgent reply acknowledges, says the clinic has been told, and offers the nearest
            // appointment. Emergency advice the model gave is kept — it is the right advice — and the offer
            // comes after it. A services list never goes out on an urgent turn.
            // The advice is kept whole, never as a fragment: the old match started mid-word inside a
            // parenthesis and cut the first sentence away, which on a head injury is the only sentence that
            // matters (2026-12-24, live). If the reply does not point at an emergency service at all, the
            // engine says it itself, complete, in the conversation's language.
            const pointsAtService = /(?:طوارئ|مستشفى|إسعاف|اسعاف|emergency|hospital|A&E|urgent care)/iu.test(replyText);
            const engineEmergencyLine = lang === "en"
                ? "This needs A&E now - go to the nearest hospital."
                : "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
            // The line that matters most is never missing: an emergency reply always tells the patient to
            // go to A&E, even when the model's own sentence only says the clinic does not handle it.
            const advisesService = /(?:روح|روحوا|اذهب|اذهبوا|راجع|راجعوا)\s*(?:أقرب\s*)?(?:مستشفى|طوارئ)|go to (?:the )?(?:nearest )?(?:hospital|A&E|emergency)/iu.test(replyText);
            // The A&E line belongs to the emergency family and nothing else (2026-12-25, parent): a
            // toothache sent to hospital teaches the patient the bot exaggerates. Ordinary pain keeps the
            // model's own advice and the booking offer.
            // Ordinary pain must not carry the A&E line even when the model's own draft has one: the whole
            // sentence goes, not just the engine's prefix (2026-12-25, parent).
            const withoutEmergencySentences = replyText
                .split(/(?<=[.!؟])\s+/u)
                .filter((sentence) => !/(?:طوارئ|مستشفى|إسعاف|emergency|hospital|A&E|urgent care|اللي بنقدمه|بنقدم|what we (?:do )?offer|we don't offer|which one would you like)/iu.test(sentence))
                .join(" ")
                .trim();
            const emergencyAdvice = emergencyNow
                ? (advisesService
                    ? replyText.trim()
                    : [engineEmergencyLine, pointsAtService ? replyText.trim() : ""].filter(Boolean).join(" "))
                : withoutEmergencySentences;
            // Nothing on an emergency turn offers, promises or implies waiting (2026-12-25, parent): an
            // appointment offer beside "go to A&E" reads as an alternative to going. The clinic being told is
            // a statement of fact, phrased so it is not an invitation to wait, and no booking question goes
            // out at all. The staff alert above is untouched - the emergency row is still written and first.
            const acknowledge = lang === "en"
                ? "The clinic team has been alerted as well. Please don't wait for a reply from us."
                : "فريق العيادة اتبلّغ كمان. من فضلك ما تستناش رد مننا.";
            const routineAcknowledge = lang === "en"
                ? "I'm sorry you're going through that. I've told the clinic team, and they will get back to you here."
                : "حاسس بيك، وبلّغت فريق العيادة وهما هيتواصلوا معاك هنا.";
            const offer = lang === "en"
                ? "Would you like me to book you the nearest appointment?"
                : "تحب أحجزلك أقرب ميعاد؟";
            if (emergencyNow) {
                // One alert, said once (2026-12-25, parent: the Arabic reply said the team was told twice), and
                // never the clinic's address or phone beside a direction to hospital - the wrong thing to put
                // in front of someone in an emergency.
                const alreadyAlerted = /(?:أبلغت|ابلغت|تم إبلاغ|تم ابلاغ|فريق العيادة اتبلّغ|فريق العيادة اتبلغ|هيتواصلوا|told the clinic team|alerted the clinic team|the clinic team has been)/iu.test(emergencyAdvice);
                const clinicNow = getClinicById(eventClinicId(msg));
                const addressDigits = String(clinicNow?.address ?? "").replace(/\D/g, "");
                const clinicPhone = String(clinicNow?.phone ?? "").replace(/\D/g, "");
                const withoutClinicDetails = emergencyAdvice
                    .split(/(?<=[.!؟?])\s+/u)
                    .filter((sentence) => {
                    const digits = sentence.replace(/\D/g, "");
                    const namesAddress = /(?:العنوان|عنوان العيادة|address)/iu.test(sentence) && addressDigits.length > 3 && digits.includes(addressDigits.slice(0, 6));
                    const givesPhone = clinicPhone.length > 5 && digits.includes(clinicPhone.slice(-6));
                    return !namesAddress && !givesPhone;
                })
                    .join(" ")
                    .trim();
                reply = [withoutClinicDetails, alreadyAlerted ? "" : acknowledge].filter((part) => part.length > 0).join(" ");
            }
            else {
                reply = [emergencyAdvice, routineAcknowledge, offer].filter((part) => part.length > 0).join(" ");
            }
        }
    }
    // A reply that asks for the name turn after turn is a loop, whatever branch wrote it (2026-12-13
    // live). The handoff replaces the REPLY, and the chat is handed off: a name that arrives after the
    // handoff line writes nothing (2026-12-13, verifier — the Arabic path booked the first offered time
    // behind the handoff). A turn where the patient gave a name is not counted, and one episode writes
    // one row.
    if (!meta.engineAuthored && !meta.silentReason &&
        typeof reply === "string" &&
        /(?:your (?:full )?name|the name|what name|name to (?:confirm|complete)|اسم حضرتك|اسمك|الاسم)/i.test(reply)) {
        try {
            const session = getSession(eventClinicId(msg), msg.phone);
            const patientText = String(msg.msgText ?? "");
            const patientGaveName = isValidPatientName(patientText.trim()) || /^(?:my name is|اسمي|أنا\s)/i.test(patientText.trim());
            const ctxLoop = session?.context;
            // A reply that asks for the name means a slot is being held, whether or not the model returned
            // one: if nothing is held and the patient just named a time, hold it here so the name they give
            // next has somewhere to land (2026-12-13 live — name first, no "yes", lost the booking 5 of 5).
            if (session && ctxLoop && !ctxLoop.awaitingNameForSlot) {
                const timeMatch = /(\d{1,2})[:.](\d{2})\s*(am|pm|ص|م)?/i.exec(patientText);
                if (timeMatch) {
                    let hour = Number(timeMatch[1]);
                    const minute = timeMatch[2];
                    const marker = (timeMatch[3] ?? "").toLowerCase();
                    if ((marker === "pm" || marker === "م") && hour < 12)
                        hour += 12;
                    if ((marker === "am" || marker === "ص") && hour === 12)
                        hour = 0;
                    const hhmm = `${String(hour).padStart(2, "0")}:${minute}`;
                    const clinicRow = (() => {
                        try {
                            return getClinicById(eventClinicId(msg));
                        }
                        catch {
                            return null;
                        }
                    })();
                    // The day the patient names, then the day of the slot already held, and only then the day of
                    // an older offer (2026-12-13): rebuilding from the offer alone moved a time the model had
                    // validated for tomorrow onto today, and a wrong-day appointment is invisible until the visit.
                    const day = parseTargetDate(patientText, clinicRow?.tz ?? "Africa/Cairo")?.date ??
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
                const handoffLine = lang === "en"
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
                        upsertConversationState(msg.phone, { state: "welcome", context: ctxLoop }, eventClinicId(msg));
                    }
                    catch { }
                    // One row per episode: the later messages of the same stuck conversation are the same
                    // question, and a row each would be noise for the clinic.
                    reply = firstOfEpisode ? queueMissingInformation(msg, lang) : handoffLine;
                }
                else {
                    persistConversation(msg.phone, eventClinicId(msg), session);
                }
            }
        }
        catch (err) {
            logger.warn({ err }, "name-loop counter failed");
        }
    }
    // A question about a facility the clinic has no record of gets the staff handoff, never a guess
    // (2026-12-13): "is there parking?" was answered "Yes." with nothing behind it. This runs outside
    // the inner guard chain and only for short replies that carry no recorded fact.
    // A turn the provider never answered (or that staff took over) owns its own copy and its own row;
    // the facility gate does not rewrite a holding line (2026-12-13).
    if (!meta.engineAuthored && !meta.silentReason && typeof reply === "string" && reply.trim()) {
        let facilityClinic = null;
        try {
            facilityClinic = getClinicById(eventClinicId(msg));
        }
        catch {
            facilityClinic = null;
        }
        const patientText = String(msg.msgText ?? "");
        // Every question in the message is answered, in the order it was asked (2026-12-16). When this
        // pass speaks, the single-subject gate below stands down: the answers are already composed.
        const composed = facilityClinic
            ? composeMultiQuestion(patientText, facilityClinic, /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en")
            : null;
        if (composed) {
            const bookingHalf = split.facility &&
                split.booking !== String(msg.msgText ?? "") &&
                !facilitySubjectIn(reply);
            reply = bookingHalf ? `${reply.trim()}\n${composed.text}` : composed.text;
            for (const subjectId of composed.unrecorded) {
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
        const verdict = composed ? { action: "pass" } : guardFacilityReply(patientText, reply, facilityClinic, {
            lang: /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en",
            before: apptBeforeGate,
            after: snapshotAppointment(msg.phone, eventClinicId(msg)),
        });
        // A message that asked to book as well as asking about the facility: the booking half has its own
        // answer from the normal flow, and it must not be dropped (2026-12-13).
        const mixedBooking = split.facility &&
            split.booking !== String(msg.msgText ?? "") &&
            !facilitySubjectIn(reply);
        if (verdict.action === "handoff") {
            const handoff = queueMissingInformation(msg, /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en");
            reply = mixedBooking ? `${reply.trim()}\n${handoff}` : handoff;
        }
        else if (verdict.action === "composed") {
            // The engine's own words: what the database says this turn did, then one answer per subject.
            // The booking half's own answer leads when the message asked to book as well.
            reply = mixedBooking ? `${reply.trim()}\n${verdict.text}` : verdict.text;
            // One row per subject that had no record, so a second question is never silently dropped.
            for (const subjectId of verdict.unrecorded) {
                if (meta.silentReason)
                    break;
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
        const handedOff = /passed your (?:question|message) to the clinic team|بعتّ (?:سؤالك|رسالتك) لفريق العيادة|مش مسجلة عندي|don't have that information/i.test(reply);
        let tz = "Africa/Cairo";
        try {
            tz = getClinicById(eventClinicId(msg))?.tz || tz;
        }
        catch {
            /* keep the default */
        }
        if (!meta.engineAuthored && !meta.catalogPriceReply && !handedOff && shouldAskWhichDay(patientText, reply, tz)) {
            reply = /[\u0600-\u06FF]/.test(patientText) ? ASK_WHICH_DAY.ar : ASK_WHICH_DAY.en;
        }
    }
    // A number that belongs to neither the clinic nor this patient never leaves the engine
    // (2026-12-11): the model can echo one it saw in the knowledge base or another patient's row.
    if (typeof reply === "string" && reply.trim()) {
        const clinicPhone = (() => {
            try {
                return getClinicById(eventClinicId(msg))?.phone ?? null;
            }
            catch {
                return null;
            }
        })();
        const scrubbed = scrubForeignPhones(reply, clinicPhone, msg.phone);
        if (scrubbed.found.length > 0) {
            logger.warn({ phone: maskPhone(msg.phone), clinic_id: eventClinicId(msg), replaced: scrubbed.found.length }, "outbound reply named a phone number that is neither the clinic's nor this patient's — replaced");
            reply = scrubbed.text;
        }
    }
    const text = String(msg.msgText ?? "");
    // Run after the optional writer: it can shorten an otherwise useful answer into a dead end.
    // Do not interfere with explicit takeover or duplicate a provider-failure notification.
    if (!meta.engineAuthored && !meta.silentReason && !meta.catalogPriceReply && isBareInformationDeadEnd(reply)) {
        const lang = /[\u0600-\u06FF]/.test(text) ? "ar" : "en";
        // A booking request with a time is the engine's to serve, never the staff's to read
        // (2026-12-14, live: "tomorrow 6 PM" became a handoff).
        const held = holdStatedTimeForBooking(msg, text, lang);
        if (held)
            return held;
        return queueMissingInformation(msg, lang);
    }
    // A promise that a person will follow up must have a row behind it (2026-12-14, verifier):
    // "بعتّ سؤالك لفريق العيادة" with nothing queued, and "the doctor will answer your questions at
    // your visit", both reached patients with no row. Either the row is written here or the promise is
    // not made.
    if (!meta.silentReason && typeof reply === "string" && promisesStaffFollowUp(reply)) {
        // A request to book is the most common thing a patient asks for and is never a handoff
        // (2026-12-14, live on 011: "tomorrow 6 PM" came back as "I passed your message to the clinic
        // team"). The booking path takes the turn over, and no row is written for a handoff that did not
        // happen.
        const bookingLang = /[\u0600-\u06FF]/.test(text) ? "ar" : "en";
        // A clinic with no doctors cannot serve a booking at all: its handoff is the correct answer and
        // its row is already written (2026-12-15).
        const noDoctors = (getClinicById(eventClinicId(msg))?.doctors ?? []).length === 0;
        const bookingHeld = noDoctors ? null : holdStatedTimeForBooking(msg, text, bookingLang);
        if (bookingHeld) {
            reply = bookingHeld;
            return reply;
        }
        try {
            const phoneKey = canonicalPhone(String(msg.phone ?? ""));
            const already = hasNotificationRowFor(eventClinicId(msg), msg.phone, new Date(Date.now() - 60_000).toISOString());
            if (!already) {
                const written = createNotification({
                    clinic_id: eventClinicId(msg),
                    kind: "skipped",
                    phone: phoneKey,
                    patient_name: null,
                    message: text.slice(0, 500),
                    bot_reply: reply,
                    detail: { reason: "promise_without_row" },
                });
                if (written === null)
                    throw new Error("notification row was not written");
                logger.info({ phone: maskPhone(msg.phone), clinic_id: eventClinicId(msg) }, "reply promised a staff follow-up with no row — one written before sending");
            }
        }
        catch (err) {
            logger.warn({ err }, "could not write the row behind a staff-follow-up promise");
            // No row means no promise (2026-12-15, verifier): a patient told "the team will answer you"
            // when nobody was told is worse than an honest sentence.
            reply = /[\u0600-\u06FF]/.test(String(reply))
                ? "معلش، مقدرتش أوصل سؤالك لفريق العيادة دلوقتي. تحب أحاول تاني؟"
                : "Sorry — I couldn't reach the clinic team just now. Would you like me to try again?";
        }
    }
    const said = typeof reply === "string" && reply.trim().length > 0;
    // A human is handling this chat: the bot stays out of it, but it is still visible in the queue.
    if (meta.silentReason === "takeover") {
        try {
            recordSilentMessage(msg, "takeover", text, said ? reply : null);
        }
        catch {
            journalSkippedTurn({
                clinic_id: eventClinicId(msg),
                phone: msg.phone.replace(/@.*$/, ""),
                reason: "takeover",
                text: text.slice(0, 500),
            });
        }
        if (said)
            return reply;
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
        }
        catch (err) {
            logger.warn({ err }, "could not record the takeover holding line");
        }
        return "";
    }
    // The model never answered (provider failure), so whatever went out is a holding line.
    // Staff should see the message that nobody really answered.
    if (meta.silentReason === "skipped") {
        recordSilentMessage(msg, "skipped", text, said ? reply : null);
        if (said)
            return reply;
    }
    if (said)
        return reply;
    // Nothing was said to this patient. Count it, show it, and still answer politely.
    const lang = text && !/[\u0600-\u06FF]/.test(text) ? "en" : "ar";
    recordSilentMessage(msg, "skipped", text);
    logger.error({ phone: maskPhone(msg.phone) }, "empty reply produced — recorded as skipped and sending the polite retry message");
    return transientReply(lang);
}
async function handleTextMessageInner(msg, meta = {}) {
    const activeClinic = getClinicById(eventClinicId(msg));
    if (!activeClinic) {
        return "العيادة لسه بتتجهز. جرّب تاني بعد شوية.";
    }
    const clinic = activeClinic;
    const tz = activeClinic.tz || "Africa/Cairo";
    const targetClinicId = activeClinic.id;
    // ── The model-first engine (2026-12-18) ───────────────────────────────────────────────────────
    // Chosen by ENGINE_MODE, default "rules". The rule engine below is untouched and is the way back:
    // one environment variable, no revert. Everything deterministic stays outside this branch — the
    // inbound kind gate, the outbound proof gate, the empty-body rule and the queue all run before a
    // turn ever reaches here, and none of them reads this flag.
    if ((process.env.ENGINE_MODE ?? "rules") === "model") {
        const priorState = getConversationStateAnyForm(msg.phone, activeClinic.id);
        const priorHistory = (priorState?.context?.history ?? [])
            .filter((turn) => turn && (turn.role === "user" || turn.role === "assistant") && String(turn.content ?? "").trim());
        const patientText = String(msg.msgText ?? "");
        const result = await runModelFirstTurn(activeClinic, msg.phone, patientText, priorHistory, {
            pendingBooking: readPendingModelBooking(priorState?.context?.pendingModelBooking),
            catalogPriceContext: typeof priorState?.context?.modelCatalogPriceQuery === "string" ? priorState.context.modelCatalogPriceQuery : undefined,
            previousReplyWasPrice: priorState?.context?.modelLastReplyWasPrice === true,
            slotOffer: readModelSlotOffer(priorState?.context?.modelSlotOffer),
        });
        if (result.catalogPriceReply)
            meta.catalogPriceReply = true;
        if (result.engineAuthored)
            meta.engineAuthored = true;
        try {
            upsertConversationState(msg.phone, {
                state: (priorState?.state ?? "welcome"),
                context: {
                    ...(priorState?.context ?? {}),
                    history: [...priorHistory, { role: "user", content: patientText }, { role: "assistant", content: result.reply }],
                    pendingModelBooking: result.pendingBooking ?? null,
                    modelSlotOffer: result.slotOffer ?? null,
                    modelCatalogPriceQuery: result.catalogPriceContext ?? priorState?.context?.modelCatalogPriceQuery ?? null,
                    modelLastReplyWasPrice: Boolean(result.catalogPriceContext),
                },
            }, activeClinic.id);
        }
        catch (err) {
            logger.warn({ err, clinic_id: activeClinic.id }, "model-first turn could not persist its history");
        }
        logger.info({ clinic_id: activeClinic.id, tools: result.toolCalls.map((call) => call.name), stripped: result.stripped, providerFailed: result.providerFailed }, "model-first turn");
        return result.reply;
    }
    // An appointment that ended and nobody attended to is marked before this turn is answered
    // (2026-12-13): the only writer of a no-show used to be the patient's own message, so a patient
    // who never turned up left the clinic's day list showing them coming. Lazy sweep, idempotent,
    // never throws into the reply.
    try {
        sweepOverdueAppointments(targetClinicId);
    }
    catch (err) {
        logger.warn({ err, clinic_id: targetClinicId }, "overdue no-show sweep failed");
    }
    // Snapshot what the database holds before this turn (2026-12-13): a reply that claims an
    // appointment was created, changed or cancelled is checked against reality before it is sent.
    const apptBefore = snapshotAppointment(msg.phone, targetClinicId);
    let conversation = getSession(activeClinic.id, msg.phone);
    // What the patient saw last, before this turn changes anything: used at the end to catch a reply
    // that repeats it word for word (2026-12-14 live on 011). It lives in the context because the
    // engine's own replacement lines are not what the transcript stores.
    const lastAssistantAtTurnStart = conversation?.context
        ?.lastSentReply;
    let customer = getCustomerByPhone(msg.phone, activeClinic.id);
    const initialLang = (conversation?.context.language || customer?.language || "ar");
    let userText = clipInboundText(msg.msgText || "");
    // Franco-Arabic is Arabic in Latin letters: keep an Egyptian patient in the Arabic flow.
    const detectedLang = isFrancoArabic(userText) ? "ar" : detectLanguage(userText, initialLang);
    if (!customer || customer.language !== detectedLang) {
        customer = upsertCustomer({ phone: msg.phone, language: detectedLang }, activeClinic.id);
    }
    if (conversation) {
        conversation.context.language = detectedLang;
    }
    // A chat that has promised the patient a person is inert (2026-12-13, verifier): nothing typed
    // here writes an appointment, and the answer is the same promise until staff pick it up.
    if (conversation && conversation.context.handedOff) {
        // A line the patient has just seen must not arrive again word for word (2026-12-14): these
        // early returns skip the duplicate check further down, so «؟» then «.» sent the same promise
        // twice. Say the same thing, freshly.
        const promise = detectedLang === "en"
            ? "I've passed this to the clinic team — someone will reply here."
            : "بعتّ رسالتك لفريق العيادة وهيرد عليك حد هنا.";
        const out = freshLine(promise, lastAssistantAtTurnStart, detectedLang);
        // Remember what the patient saw, so the next message can tell whether it is a repeat.
        try {
            const ctx = (getConversationStateAnyForm(msg.phone, activeClinic.id)?.context ?? {});
            upsertConversationState(msg.phone, { state: "escalate", context: { ...ctx, handedOff: true, lastSentReply: out } }, activeClinic.id);
        }
        catch {
            // best effort: the line still goes out, it just is not remembered
        }
        return out;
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
            }
            catch (err) {
                logger.warn({ err, phone: maskPhone(msg.phone) }, "could not alert staff that a held patient wants to book");
            }
            // A request to book is a booking, in whatever words it arrives (2026-12-14): it may never end
            // in «وصلت رسالتك، وفريق العيادة هيرد عليك». The chat comes back to the bot, staff are told it
            // did, and this very turn is answered. Decided on intent, never on a list of phrases.
            setHumanTakeover(msg.phone, false, activeClinic.id);
            clearTakeoverHolding(msg.phone, activeClinic.id);
            try {
                const { escalateReason: _dropped, ...rest } = (persistedState?.context ?? {});
                upsertConversationState(msg.phone, { state: "welcome", context: rest }, activeClinic.id);
            }
            catch (err) {
                logger.warn({ err, phone: maskPhone(msg.phone) }, "could not return a held chat to the bot for a booking");
            }
            persistedState = getConversationStateAnyForm(msg.phone, activeClinic.id);
        }
        if (!isFreshIntent) {
            logger.info({ phone: maskPhone(msg.phone) }, "🤫 Human takeover active — suppressing bot reply to prevent looping");
            meta.silentReason = "takeover";
            if (conversation) {
                conversation.msgs.push({ role: "user", content: userText });
            }
            try {
                const db = getDbInstance();
                const pState = getConversationState(msg.phone, activeClinic.id);
                const history = pState?.context?.history || (conversation?.msgs ? [...conversation.msgs] : []);
                if (!history.some((m) => m.content === userText && m.role === "user")) {
                    history.push({ role: "user", content: userText });
                }
                const newCtx = { ...(pState?.context || {}), history };
                // Every id form (2026-12-11): a bare-number message used to miss a row keyed by the JID and
                // the patient's history was dropped on the floor.
                const idForms = phoneIdForms(msg.phone);
                db.prepare(`UPDATE conversation_state
           SET context = ?, last_interaction_at = ?
           WHERE clinic_id = ? AND customer_id IN (${idForms.map(() => "?").join(", ")})`).run(JSON.stringify(newCtx), new Date().toISOString(), activeClinic.id, ...idForms);
            }
            catch (err) {
                logger.warn({ err, phone: maskPhone(msg.phone) }, "Failed to persist user message in takeover mode");
            }
            return "";
        }
    }
    // An explicit request for a person is an action, not model-generated copy.
    if (requestsClinicStaff(userText)) {
        const reply = transientReply(detectedLang);
        const state = getConversationState(msg.phone, targetClinicId);
        const history = (conversation?.msgs ?? state?.context?.history ?? []);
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
            if (id === null)
                throw new Error("could not queue patient-requested handoff");
        })();
        deleteSession(targetClinicId, msg.phone);
        return reply;
    }
    // «اقصد اسمه ايه» right after the doctor list asks for the name we just gave (2026-12-17, live):
    // the follow-up has no doctor word of its own, so it fell to the model and the patient was asked
    // for a time instead. A pronoun follow-up carries the question it follows.
    const recentTurns = (conversation?.msgs ?? persistedState?.context?.history ?? []);
    const lastAssistantLine = [...recentTurns].reverse().find((turn) => turn.role === "assistant" && String(turn.content ?? "").trim())?.content ?? "";
    const nameFollowUp = doctorNameFollowUp(activeClinic, userText, lastAssistantLine, detectedLang);
    if (nameFollowUp)
        return nameFollowUp;
    const factReply = clinicFactReply(activeClinic, userText, detectedLang);
    if (factReply) {
        // A factual answer neither books nor commits a pending change. Explicitly abandoning an
        // existing reschedule before asking a fact still clears that draft.
        if (/(?:خلاص سيبك|never mind|forget it)/i.test(userText)) {
            const ctx = conversation?.context ?? persistedState?.context;
            if (ctx) {
                const next = { ...ctx, rescheduleDraft: null, pendingReschedule: null };
                if (conversation) {
                    Object.assign(conversation.context, next);
                    persistConversation(msg.phone, targetClinicId, conversation);
                }
                else if (persistedState)
                    upsertConversationState(msg.phone, { state: persistedState.state, context: next }, targetClinicId);
            }
        }
        // The fact answer is part of the conversation (2026-12-17, live): without it in the transcript,
        // the turn after it («اقصد اسمه ايه») could not see that we had just named the doctors, and the
        // pronoun had nothing to point at.
        // A patient's first question persists exactly like a later one (2026-12-17, verifier): on a fresh
        // thread there is no in-memory conversation yet, so this step was skipped and the fact answer
        // never reached the stored history. The turn after it («اقصد اسمه ايه») then had nothing to point
        // at, which is why the pronoun follow-up only worked once the thread already had turns.
        if (conversation) {
            conversation.msgs.push({ role: "user", content: userText }, { role: "assistant", content: factReply });
            persistConversation(msg.phone, activeClinic.id, conversation);
        }
        else {
            const stored = getConversationStateAnyForm(msg.phone, activeClinic.id);
            const priorHistory = (stored?.context?.history ?? []);
            upsertConversationState(msg.phone, {
                state: (stored?.state ?? "welcome"),
                context: {
                    ...(stored?.context ?? {}),
                    history: [...priorHistory, { role: "user", content: userText }, { role: "assistant", content: factReply }],
                },
            }, activeClinic.id);
        }
        return factReply;
    }
    if (!looksLikeBookingRequest(userText) &&
        /(?:بقالي.{0,40}(?:بستن[ىي]|مستن[ىي])|محدش (?:رد|بيرد)|(?:مستن[ىي]|بستن[ىي]).{0,30}(?:رد|امبارح)|\b(?:waiting (?:for (?:a |an )?(?:reply|response)|since|.{1,35}\bfor (?:a |an )?(?:reply|response))|nobody (?:answers|replied)|no one (?:answers|replied))\b)/i.test(normalizeArabicLetters(userText))) {
        return detectedLang === "en" ? "Sorry you had to wait. What can I help you with?" : "معلش على التأخير. أقدر أساعدك في إيه؟";
    }
    // A service question is answered from the clinic's own service and price list (2026-12-15). Live
    // English: "Do you treat sensitive teeth?" was handed to staff 3 times out of 4 and filed a
    // complaint row, for something the clinic lists. The clinic's data answers it; only a treatment the
    // clinic does not list goes to the team, and then the patient is told plainly that we do not have
    // it rather than that someone will answer.
    if (asksAboutService(userText) &&
        !namesClockTime(userText) &&
        !requestsBookingOpenings(userText) &&
        !isCancelIntent(userText) &&
        !isRescheduleIntent(userText) &&
        !getActiveAppointmentByPhone(msg.phone, activeClinic.id)) {
        const svc = serviceFromClinic(userText, activeClinic, detectedLang);
        if (svc.known) {
            conversation?.msgs.push({ role: "user", content: userText }, { role: "assistant", content: svc.answer });
            if (conversation)
                persistConversation(msg.phone, activeClinic.id, conversation);
            logger.info({ phone: maskPhone(msg.phone), service: svc.service }, "answered a service question from the clinic's list");
            return svc.answer;
        }
        // A treatment the engine can look up but the clinic does not list: say so plainly, never promise
        // a yes. A message that names no treatment at all keeps the flow it already had.
        if (svc.lookedUp) {
            // The clinic does not list it: say plainly that it is not on file, and queue the question for
            // the team (2026-12-15). That is the only case that becomes clinic work.
            logger.info({ phone: maskPhone(msg.phone) }, "a service question the clinic does not list — said so plainly and queued");
            return queueMissingInformation(msg, detectedLang);
        }
    }
    // A bare hello is a complete request. Render the invitation here so neither model can omit it.
    // Coverage questions arrive in words that never say "insurance" (2026-12-16): «بتغطوا العلاج؟»,
    // «انا معايا كارنيه شركة», "is the treatment covered by my plan", "do you accept my company card".
    // Recognition only. The answer is still the clinic's recorded line or the honest handoff, because
    // the data model holds no coverage to reason from: an invented yes is the worst answer available.
    // The vocabulary is kept to coverage words so a price or a service question keeps its own answer.
    const insurance = COVERAGE_QUESTION.test(normalizeArabicLetters(userText));
    if (insurance && !isCancelIntent(userText) && !isRescheduleIntent(userText) && !requestsBookingOpenings(userText)) {
        const recorded = matchLocalKnowledge(userText, targetClinicId)?.trim();
        // A recorded answer is returned in the clinic's own words whatever language the patient asked in
        // (2026-12-16, verifier). An Arabic-only policy asked about in English used to fail the language
        // test, skip the handoff below, and fall through the whole block: the question was dropped and
        // the patient read a booking offer. There are two outcomes here, never three.
        if (recorded && !isBareInformationDeadEnd(recorded))
            return recorded;
        return queueMissingInformation(msg, detectedLang);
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
        const history = (conversation?.msgs ?? persistedState?.context?.history ?? []);
        const turns = [{ role: "user", content: userText }, { role: "assistant", content: reply }];
        if (conversation) {
            conversation.msgs.push(...turns);
            persistConversation(msg.phone, targetClinicId, conversation);
        }
        else {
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
        const priorHistory = (conversation?.msgs ?? persistedState?.context?.history ?? []);
        const deleteTurns = [{ role: "user", content: userText }, { role: "assistant", content: reply }];
        if (conversation) {
            conversation.msgs.push(...deleteTurns);
            persistConversation(msg.phone, targetClinicId, conversation);
        }
        else {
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
        const priorHistory = (conversation?.msgs ?? persistedState?.context?.history ?? []);
        const declineTurns = [{ role: "user", content: userText }, { role: "assistant", content: closing }];
        if (conversation) {
            conversation.msgs.push(...declineTurns);
            persistConversation(msg.phone, targetClinicId, conversation);
        }
        else {
            upsertConversationState(msg.phone, {
                state: persistedState?.state ?? "welcome",
                context: { ...(persistedState?.context ?? {}), language: detectedLang, history: [...priorHistory, ...declineTurns] },
            }, targetClinicId);
        }
        return closing;
    }
    // Automated Reminder Attendance Acknowledgment & Clinical Confirmation (US2 / Phase 4)
    const cleanMsg = userText.trim();
    const isAckReply = /^(تأكيد|تاكيد|تأكيد الحضور|تاكيد الحضور|تأكيد الحجز|تاكيد الحجز|تم التأكيد|تم التاكيد|أكد الموعد|اكد الموعد|حاضر|ان شاء الله حاضر|ان شاء الله هاجي|تمام هاجي|تمام|موافق|أيوة|ايوه|نعم|حاضر ان شاء الله|اكيد)$/i.test(cleanMsg) ||
        /^(تأكيد|تاكيد|حاضر|هاجي|مؤكد|تمام جاى|تمام جاي)/i.test(cleanMsg) ||
        /^(confirm|confirmed|yes|i will attend|will attend|attending|sure|ok|okay)/i.test(cleanMsg);
    // «مش هقدر أجي» with the hamza the patient actually types, «مش جاي», and the English people write
    // rather than the English a form would (2026-12-13): none of these were recognised, so a patient
    // saying they could not come left the appointment standing and the clinic was never told.
    const isNoShowReply = /^(?:ولكنني لم احضر|ولكني لم احضر|لم احضر|لم أحضر|ما حضرت|ما جيت|مش هاجي|مش هاجى|مش هقدر اجي|مش هقدر أجي|مش هقدر احضر|مش هقدر أحضر|مش هعرف اجي|مش هعرف أجي|مش جاي|مش جاى|مش جاية|مش هجيب|اعتذر عن الحضور|اعتذر مش جاي|للاسف مش هقدر|اعتذر)[\s.!،؟]*$/i.test(cleanMsg) ||
        /^(?:i can'?t make it|i can not make it|i won'?t be able to come|i won'?t be able to make it|can'?t come|cannot come|not coming|cancel|cannot attend|can'?t attend|won'?t make it|will not attend|unable to attend|i won'?t attend)[\s.!]*$/i.test(cleanMsg);
    // A patient warning that they are on the way but late is not a decline (2026-12-13): it was not
    // recognised at all, and the front desk is the one place it matters.
    const isLateReply = /^(?:هتأخر|هأتأخر|هتاخر|هأتاخر|هتأخر عليكم|هتأخر عليكو|هأتأخر عليكم|جاي متأخر|جاية متأخرة|متأخر شوية|هتأخر شوية|انا جاي متأخر|أنا جاي متأخر)(?:\s+شوية|\s+عليكم|\s+عليكو|\s+يا\s+دكتور)?[\s.!،؟]*$/i.test(cleanMsg) ||
        /^(?:i'?ll be late|i will be late|i'?m running late|running late|i'?m going to be late|i'?ll be a bit late|i'?ll be a little late|be late|a bit late)[\s.!]*$/i.test(cleanMsg);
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
        .format(new Date(engineNowMs()))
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
    const hasSentReminder = (phone) => {
        try {
            const row = getDbInstance()
                .prepare(`SELECT 1 FROM reminder r JOIN appointment a ON a.id = r.appointment_id
           WHERE a.phone = ? AND a.clinic_id = ? AND a.status = 'confirmed' AND r.status = 'sent' LIMIT 1`)
                .get(phone, targetClinicId);
            return Boolean(row);
        }
        catch {
            return false;
        }
    };
    if (isAckReply && hasSentReminder(msg.phone)) {
        const db = getDbInstance();
        let active = getActiveAppointmentByPhone(msg.phone, targetClinicId, nowWallClock);
        if (!active && msg.contactPhone) {
            active = getActiveAppointmentByPhone(msg.contactPhone, targetClinicId, nowWallClock);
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
            }
            catch {
                if (active.start_at < nowWallClock)
                    isElapsed = true;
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
            db.prepare("UPDATE reminder SET status = 'acknowledged', run_after = ? WHERE appointment_id = ?").run(nowIso, active.id);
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
    const isBookingIntent = /(عايز احجز|عاوز احجز|احجزلي|احجز لي|حجز موعد|حجز كشف|كشف جديد|حجز ميعاد|معاد جديد|استفسر عن المواعيد|استفسار عن المواعيد|المواعيد المتاح[ةه]|مواعيد الكشف|مواعيد بكره|المواعيد بكره|مواعيد غدا|مواعيد غداً|مواعيد النهارده|مواعيد اليوم|فاضي بكره|متاح بكره|فاضي النهارده|متاح النهارده|book|appointment|schedule|consultation|available|slot)/i.test(cleanUserText) ||
        (/(بكره|بكرة|غدا|غداً|النهارده|النهاردة|اليوم|بعد بكره|بعد بكرة|today|tomorrow)/i.test(cleanUserText) &&
            /(موعد|ميعاد|مواعيد|كشف|حجز|متاح|فاضي|ساعة|ساعه|book|slot|time|available)/i.test(cleanUserText));
    if (!isBookingIntent &&
        (!conversation || conversation.state === "welcome" || conversation.state === "done")) {
        const kbAnswer = matchLocalKnowledge(userText, activeClinic.id);
        if (kbAnswer) {
            if (detectedLang === "en" && /[\u0600-\u06FF]/.test(kbAnswer)) {
                // Do not return raw Arabic answers to an English speaker! Let the LLM handle it with proper English translation.
            }
            else {
                logger.info({ phone: maskPhone(msg.phone), answerLength: kbAnswer.length }, "⚡ answered directly from knowledge base (fast match)");
                const followUp = detectedLang === "en"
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
                const timeGuidance = detectTimeInquiry(lastUserMsg, currentClinic, currentClinic.tz, convLang, carriedRequestDay(msgs, currentClinic.tz));
                // A time already on the table must be named by the model in the patient's own words, or it
                // answers «اليوم» about a slot two days out (live, 2026-12-10).
                const proposedSlotContext = renderProposedSlotContext(conversation?.context.proposedSlot, convLang);
                // If the patient narrowed or repeated without choosing, the offered list is spent: the
                // model is told to offer ONE time and ask yes/no instead of reprinting it (2026-12-12).
                const narrowedNoPick = Boolean(conversation?.context.offeredSlots) &&
                    !appointmentTime(lastUserMsg) &&
                    (isBareYes(lastUserMsg) ||
                        /(الصبح|الصبحية|الصباح|بالليل|المساء|بعد الضهر|بعد الظهر|بكرة|النهاردة|النهارده|أي يوم|اي يوم|السبت|الأحد|الاحد|الاثنين|الإثنين|الثلاثاء|الأربعاء|الاربعاء|الخميس|الجمعة|morning|evening|afternoon|tomorrow|today|any day|saturday|sunday|monday|tuesday|wednesday|thursday|friday)/i.test(lastUserMsg));
                const offeredContext = renderOfferedSlotsContext(conversation?.context.offeredSlots, convLang, narrowedNoPick);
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
                if (conversation)
                    conversation.context.namedTimeFact = undefined;
                if (namedClock) {
                    const h24 = namedClock.period === "am"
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
                    const free = !!namedDay &&
                        listAvailableSlots(namedDay, currentClinic, conversation?.context.doctorName ?? null).some((sl) => sl.start_at.slice(0, 10) === namedDay && sl.start_at.slice(11, 16) === hhmm);
                    const label = formatTime12h(`${namedDay ?? todayInZone(currentClinic.tz)}T${hhmm}:00`, convLang);
                    if (!namedDay) {
                        // No day anywhere in the thread: ask which day instead of judging the time against
                        // today, which is how a bare «6 المغرب» on a Friday read as "the clinic is closed".
                        if (conversation)
                            conversation.context.namedTimeFact = undefined;
                        namedSlotContext = `==== الوقت اللي المريض طلبه ====\n• المريض طلب ${label} من غير ما يحدد يوم. اسأله يقصد أنهي يوم قبل أي كلام عن متاح أو مش متاح، ومتقولش إن العيادة مقفولة.`;
                    }
                    else {
                        // «محجوزة» may only be said about a time that is actually occupied. A time off the slot
                        // grid (21:45 in a 20-minute grid) is not booked, and calling it booked is a lie the
                        // patient can catch at the desk (2026-12-11, found by the reminder test).
                        const taken = !!namedDay &&
                            listAppointments({ clinicId: activeClinic.id }).some((a) => a.start_at.slice(0, 10) === namedDay && a.start_at.slice(11, 16) === hhmm && a.status !== "cancelled");
                        if (conversation)
                            conversation.context.namedTimeFact = { label, free, taken };
                        namedSlotContext = free
                            ? `==== الوقت اللي المريض طلبه ====\n• المريض طلب ${label} يوم ${namedDay}: متاح. أكد له الساعة دي بنفسها واسأله عن اسمه، ومتعرضش مواعيد تانية بدالها.`
                            : `==== الوقت اللي المريض طلبه ====\n• المريض طلب ${label} يوم ${namedDay}: مش متاح أو خارج ساعات العمل. قول له إنها مش متاحة واعرض أقرب مواعيد حقيقية، ومتقولش إن العيادة مقفولة في وقت هي فيه مفتوحة.`;
                    }
                }
                const ragContext = [activeContext, proposedSlotContext, offeredContext, timeGuidance, knowledgeContext(currentClinic.id, convLang), namedSlotContext].filter(Boolean).join("\n");
                // Two days, not four (2026-12-15, parent): every day in this list is paid for on every turn
                // that calls the model, and a patient who asks for a later day is served by the engine's own
                // availability check, which reads the real slots rather than this context. Measured with
                // scripts/provider-load.ts before the trim: 4,049 prompt tokens per booking turn.
                const multiDaySlots = listMultiDayAvailableSlots(todayInZone(currentClinic.tz), 2, currentClinic, conversation?.context.doctorName ?? null);
                let rawReply = await askLLM(msgs, currentClinic, multiDaySlots, ragContext, convLang);
                // A service the clinic never priced (Ahmed's finding, 2026-12-09): the bot is the clinic's
                // own number, so "call the clinic" is circular. Answer honestly and put the question in the
                // staff queue, without turning on takeover (the patient can still book afterwards).
                const unpricedService = unpricedServiceAsked(lastUserMsg, currentClinic.price_list);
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
                            patient_name: conversation?.context?.name ?? null,
                            message: lastUserMsg,
                            bot_reply: rawReply.reply,
                            detail: { service: unpricedService },
                            at: new Date().toISOString(),
                        });
                    }
                    catch (err) {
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
                            : (holdStatedTimeForBooking(msg, lastUserMsg, convLang) ?? deadEndReply(convLang)),
                    };
                    try {
                        createNotification({
                            clinic_id: currentClinic.id,
                            kind: moneyContext ? "price_question" : "complaint",
                            phone: msg.phone,
                            patient_name: conversation?.context?.name ?? null,
                            message: lastUserMsg,
                            bot_reply: rawReply.reply,
                            detail: { service: null },
                            at: new Date().toISOString(),
                        });
                    }
                    catch (err) {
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
                        const times = offered.map(({ start_at }) => formatTime12h(start_at, convLang)).join(convLang === "en" ? ", " : "، ");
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
                        conversation.context.pendingReschedule = { ...slot, appointmentId: active.id, originalStart: active.start_at };
                        const from = `${dateLabel(active.start_at, convLang)} الساعة ${formatTime12h(active.start_at, convLang)}`;
                        const to = `${dateLabel(slot.start_at, convLang)} الساعة ${formatTime12h(slot.start_at, convLang)}`;
                        rawReply = {
                            ...rawReply,
                            action: "reply",
                            slot: null,
                            reply: convLang === "en"
                                ? `Just to confirm: move your appointment from ${from} to ${to}? Reply "yes" and I will move it.`
                                : `أحوّل موعدك من ${from} لـ ${to}؟ قول "أيوه" وأنا أظبطه.`,
                        };
                    }
                }
                const llmReply = stripInventedReason(enforceCancelFlow(rawReply, msgs, convLang));
                // The provider failed and this is a holding line, not an answer: staff must see it.
                if (isTransientEscalate(llmReply.reason))
                    meta.silentReason = "skipped";
                if (!needsDoctorChoice(llmReply, msgs, currentClinic))
                    return llmReply;
                // The patient never picked a doctor. Ask the model once more, in the patient's own
                // language, to ask instead of choosing; fall back to a fixed question if it still books.
                const hint = convLang === "en"
                    ? "\nIMPORTANT: this clinic has several doctors and the patient has not chosen one. Do NOT book. Ask which doctor or specialty they prefer (list them), and mention they can say 'any doctor'. Use action \"reply\" and no slot."
                    : "\nمهم: العيادة فيها أكتر من دكتور والمريض ماختارش. ممنوع تحجز. اسأله يفضل أنهي دكتور أو تخصص (اذكرهم)، وقوله ممكن يقول 'أي دكتور'. استخدم action \"reply\" من غير slot.";
                const again = await askLLM(msgs, currentClinic, multiDaySlots, ragContext + hint, convLang);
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
                        if (conversation)
                            conversation.context.lastRefusalReason = "own";
                        return false;
                    }
                }
                const latest = [...(conversation?.msgs ?? [])].reverse().find(m => m.role === "user")?.content ?? userText;
                // A model slot whose length is not on the clinic's grid is not evidence that the clinic is
                // busy (2026-12-16): when the patient's own message names that very hour, the length comes
                // from the grid. A slot the patient never named is left as the model proposed it, so the
                // invented-slot rule still refuses it.
                {
                    const namedClock = statedClockTime(latest);
                    const slotClock = String(slot.start_at ?? "").slice(11, 16);
                    if (namedClock && namedClock === slotClock) {
                        const grid = templateSlots(currentClinic, String(slot.start_at).slice(0, 10), resolveDoctorName(currentClinic, conversation?.context.doctorName ?? null) ?? null);
                        const onGrid = grid.find((g) => g.start_at.slice(11, 16) === slotClock);
                        if (onGrid && slot.end_at !== onGrid.end_at)
                            slot.end_at = onGrid.end_at;
                    }
                }
                const explicitTarget = parseTargetDate(latest, currentClinic.tz);
                const explicitWeekday = namedWeekday(latest);
                if (explicitTarget && (slot.start_at.slice(0, 10) !== explicitTarget.date ||
                    (explicitWeekday !== null && new Date(`${explicitTarget.date}T00:00:00Z`).getUTCDay() !== explicitWeekday))) {
                    if (conversation)
                        conversation.context.lastRefusalReason = "wrong-day";
                    return false;
                }
                if (!revalidateSlot(slot, currentClinic, conversation?.context.doctorName ?? null)) {
                    // Refused for availability (taken, past, off-grid), not because the model invented it.
                    // The patient hears a different, honest sentence for each.
                    if (conversation)
                        conversation.context.lastRefusalReason = "unavailable";
                    noteRefusedSlot(conversation, slot);
                    return false;
                }
                // The invented-slot rule (slotOffer.ts): a time the patient states is a normal booking; a
                // time the model proposes that the patient never said and the engine never offered is
                // refused, and slotRefusal below re-offers from the recorded list in the same turn.
                if (judgeProposedSlot({
                    startAt: slot.start_at,
                    offered: conversation?.context.offeredSlots ?? null,
                    // The engine is holding this very slot while it asks its own question, so it is a time
                    // the patient has already seen (2026-12-11 round 27). Cleared the moment the hold ends.
                    heldByEngine: (() => {
                        const c = conversation?.context;
                        if (c && (c.awaitingServiceForSlot || c.awaitingNameForSlot))
                            return c.proposedSlot?.start_at ?? null;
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
                            if (msgs[i].role === "assistant") {
                                lastAssistantIdx = i;
                                break;
                            }
                        }
                        if (lastAssistantIdx < 0)
                            return null;
                        const lastAssistant = msgs[lastAssistantIdx]?.content ?? "";
                        if (!(/متاح|available/i.test(lastAssistant) && /اسم|name/i.test(lastAssistant)))
                            return null;
                        let priorUser = "";
                        for (let i = lastAssistantIdx - 1; i >= 0; i--) {
                            if (msgs[i].role === "user") {
                                priorUser = msgs[i].content;
                                break;
                            }
                        }
                        if (!namesClockTime(priorUser))
                            return null;
                        const digits = priorUser.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
                        const stated = digits.match(/(\d{1,2})(?::(\d{2}))?\s*(الصبح|صباح\S*|العصر|الظهر|الضهر|بالليل|بالعشية|المغرب|مساء\S*|am|pm)?/i);
                        if (!stated)
                            return null;
                        let hour = Number(stated[1]);
                        const minute = Number(stated[2] ?? "0");
                        const period = (stated[3] ?? "").toLowerCase();
                        if (/مساء|العصر|الضهر|الظهر|بالليل|بالعشية|المغرب|pm/.test(period) && hour < 12)
                            hour += 12;
                        if (/الصبح|صباح|am/.test(period) && hour === 12)
                            hour = 0;
                        if (!(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59))
                            return null;
                        const affirmedClock = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
                        return String(slot.start_at).slice(11, 16) === affirmedClock ? slot.start_at : null;
                    })(),
                    // The closure was created on the turn the Conversation was built, so `userText` here is
                    // that turn's message, not the patient's latest. Read the latest from the conversation
                    // itself, or a patient who states their own time is read as inventing it (2026-12-10).
                    patientStatedTime: namesClockTime([...(conversation?.msgs ?? [])].reverse().find((m) => m.role === "user")?.content ?? userText ?? ""),
                }) === "invented") {
                    if (conversation)
                        conversation.context.lastRefusalReason = "invented";
                    noteRefusedSlot(conversation, slot);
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
            slotRefusal: (slot) => {
                // A refused time is refused for the rest of the conversation (2026-12-15, parent): it is
                // never held and never booked later, whatever the patient or the model says next. Recorded
                // here, at the one place the engine decides a proposal is refused, so no reply text has to be
                // read back to find out.
                if (slot?.start_at) {
                    const refusedCtx = conversation?.context;
                    if (refusedCtx) {
                        const seen = Array.isArray(refusedCtx.refusedAt) ? refusedCtx.refusedAt : [];
                        refusedCtx.refusedAt = [...new Set([...seen, String(slot.start_at)])].slice(-20);
                        if (refusedCtx.proposedSlot?.start_at === slot.start_at) {
                            refusedCtx.proposedSlot = undefined;
                        }
                        try {
                            if (conversation)
                                persistConversation(msg.phone, activeClinic.id, conversation);
                        }
                        catch { }
                    }
                }
                const mine = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                if (mine && mine.start_at === slot?.start_at) {
                    const label = apptLabel(mine);
                    const reply = detectedLang === "en"
                        ? `That time is already booked for you: ${label}. Would you like to keep it, move it, or cancel it?`
                        : `ده معادك المحجوز بالفعل: ${label}. تحب تسيبه زي ما هو، تغيره، ولا تلغيه؟`;
                    return { intent: "booking", action: "reply", slot: null, reply, patient_name: null };
                }
                // Re-offer from the calendar as it is now, never from the list cached when the slot was
                // first offered (2026-12-11). That cache is how a refusal came to name the very time it was
                // refusing: the operator books it, the owner closes the day, or slot_minutes changes, and
                // the cached list still holds it. A refusal must never contain the time it just refused.
                const offered = conversation?.context.offeredSlots;
                const reason = conversation?.context?.lastRefusalReason;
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
                    };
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
                    // A list is a question, not a choice: whatever the patient had chosen before is spent.
                    conversation.clearChoice();
                }
                const dayLabel = dateLabel(`${day}T00:00:00`, detectedLang);
                const why = reason === "wrong-day"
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
                            const offeredHere = (offered?.day === String(slot?.start_at ?? "").slice(0, 10) &&
                                (offered?.times ?? []).includes(String(slot?.start_at ?? "").slice(11, 16))) ||
                                conversation?.context.proposedSlot?.start_at === slot?.start_at;
                            if (!offeredHere) {
                                return detectedLang === "en" ? "that time isn't available" : "الوقت ده مش متاح";
                            }
                            const gone = slotGoneReason({ start_at: String(slot?.start_at ?? ""), end_at: String(slot?.end_at ?? "") }, clinicNow, conversation?.context.doctorName ?? null);
                            if (gone === "taken")
                                return detectedLang === "en" ? "it was taken a moment ago" : "اتحجز قبل رسالتك بلحظة";
                            if (gone === "changed") {
                                return detectedLang === "en"
                                    ? "the clinic's times changed since I offered it"
                                    : "المواعيد اتغيرت من وقت ما عرضته عليك";
                            }
                            if (gone === "past")
                                return detectedLang === "en" ? "it has already passed" : "عدّى خلاص";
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
                return { intent: "booking", action: "reply", slot: null, reply, patient_name: null };
            },
            patientNamedTime: (m) => namesClockTime(m),
            // What counts as the patient accepting a time, as opposed to the model offering one
            // (2026-12-11 round 26).
            patientAccepted: (m) => isBareYes(m) || isJustATime(m) || namesClockTime(m) || isAffirmative(m) || isRescheduleIntent(m),
            // A write that lost its slot to the patient's own existing appointment must say so
            // instead of blaming another patient (2026-12-10).
            existingAtSlot: (slot) => {
                const currentClinic = getClinicById(activeClinic.id) ?? activeClinic;
                const mine = getActiveAppointmentByPhone(msg.phone, currentClinic.id);
                if (!mine || mine.start_at !== slot.start_at)
                    return null;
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
            const savedContext = (persistedState?.context ?? {});
            const lastAt = Date.parse(String(persistedState?.last_interaction_at ?? ""));
            const fresh = Number.isFinite(lastAt) && Date.now() - lastAt < STALE_SESSION_MS;
            // `done` and `escalate` are finished conversations: resuming them made a restart inside
            // half an hour look like a patient mid-booking when the booking was already written
            // (2026-12-11).
            // A welcome conversation that still holds a choice or a held time is mid-booking, not a fresh
            // greeting: dropping its context lost the record and the name that completed it (2026-12-15).
            const holdsChoice = !!(savedContext.chosenSlot || savedContext.proposedSlot || savedContext.offeredSlots);
            const resumable = persistedState?.state &&
                (!["welcome", "done", "escalate"].includes(String(persistedState.state)) ||
                    (String(persistedState.state) === "welcome" && holdsChoice));
            if (persistedState && fresh && resumable) {
                conversation.restore(persistedState.state, savedContext, savedContext.history);
                logger.info({ phone: maskPhone(msg.phone), clinic_id: activeClinic.id, state: persistedState.state }, "resumed the stored conversation after a restart");
            }
        }
        setSession(activeClinic.id, msg.phone, conversation);
    }
    // Ensure current language is reflected in context
    conversation.context.language = detectedLang;
    // The patient's own message for this turn, on the context: the choice trace and the commit's
    // "named in their own words" check both read it (2026-12-15).
    conversation.context.lastRaw = userText;
    // A time the engine itself offered, said back by the patient, is booked (2026-12-11 round 25).
    // After the length copy offered «11:00 أو 11:30 أو 12:00» for the new doctor, «خليها 11:00 مع د.
    // سامي» was answered "مش هقدر أحجز 11:00، المواعيد اتغيرت" and then offered 9:00 — two different
    // answers to "what is free" from one engine.
    {
        // Only a message that writes the clock with minutes is read here, as before; the period is read
        // the way the rest of the engine reads it, so «6:00 pm» is 18:00 and not 06:00 (2026-12-15).
        const asked = /\b(\d{1,2})[:.](\d{2})\b/.exec(userText);
        const askedClock = asked ? statedClockTime(userText) : null;
        const heldOrOffered = conversation.context.proposedSlot?.start_at ??
            (conversation.context.offeredSlots?.day ? `${conversation.context.offeredSlots.day}T00:00:00` : null);
        const askedDay = parseTargetDate(userText, tz)?.date ?? heldOrOffered?.slice(0, 10) ?? null;
        if (asked &&
            askedDay &&
            !conversation.context.awaitingServiceForSlot &&
            !isCancelIntent(userText) &&
            !isRescheduleIntent(userText)) {
            const hhmm = askedClock ?? `${String(Number(asked[1])).padStart(2, "0")}:${asked[2]}`;
            const offeredTimes = conversation.context.offeredSlots?.times ?? [];
            const wasOffered = offeredTimes.includes(hhmm) || askedDay === heldOrOffered?.slice(0, 10);
            // A time the patient named with a day of their own is looked up even when it was never printed:
            // they are asking for it, and the answer is whether that time is free (2026-12-15).
            const match = wasOffered || !!parseTargetDate(userText, tz)
                ? listAvailableSlots(askedDay, activeClinic, conversation.context.doctorName ?? null).find((sl) => sl.start_at.slice(11, 16) === hhmm)
                : undefined;
            // A time the engine printed, or one the patient named with a day of their own: either way the
            // answer is about their own time, not about one the model picked (2026-12-15). A bare time on
            // the offered day is not enough — that answered about the wrong day.
            if (!match && (offeredTimes.includes(hhmm) || !!parseTargetDate(userText, tz))) {
                // The time the patient named was one the engine offered, and it has gone since: say that
                // about their own time and re-offer around it, instead of answering about a time the model
                // picked (2026-12-15).
                const named = slotAt(askedDay, hhmm, activeClinic);
                const gone = slotGoneReason(named, activeClinic, conversation.context.doctorName ?? null);
                const why = gone === "taken"
                    ? detectedLang === "en" ? "was taken a moment ago" : "اتحجز قبل رسالتك بلحظة"
                    : gone === "changed"
                        ? detectedLang === "en"
                            ? "is no longer on the clinic's schedule - the times changed since I offered it"
                            : "مش في مواعيد العيادة دلوقتي، المواعيد اتغيرت من وقت ما عرضته عليك"
                        : gone === "past"
                            ? detectedLang === "en" ? "has already passed" : "عدّى خلاص"
                            : gone === "notice"
                                ? detectedLang === "en" ? "is inside the notice the clinic needs" : "أقرب من المدة اللي العيادة بتحتاج إشعار قبلها"
                                : detectedLang === "en" ? "isn't available now" : "مش متاح دلوقتي";
                const pool = listAvailableSlots(askedDay, activeClinic, conversation.context.doctorName ?? null);
                const after = pool.filter((s2) => s2.start_at >= named.start_at);
                const next = (after.length ? after : pool).slice(0, 3);
                conversation.context.proposedSlot = undefined;
                conversation.clearChoice();
                if (next.length) {
                    conversation.context.offeredSlots = { day: askedDay, times: next.map((s2) => s2.start_at.slice(11, 16)) };
                }
                conversation.setState("choosing_slot");
                persistConversation(msg.phone, activeClinic.id, conversation);
                const askedLabel = formatTime12h(named.start_at, detectedLang);
                if (!next.length) {
                    return detectedLang === "en"
                        ? `${askedLabel} ${why} and nothing is free that day. Which day suits you?`
                        : `${askedLabel} ${why} ومفيش مواعيد فاضية اليوم ده. أنهي يوم يناسبك؟`;
                }
                const times = next.map((s2) => formatTime12h(s2.start_at, detectedLang)).join(detectedLang === "en" ? ", " : "، ");
                return detectedLang === "en"
                    ? `Sorry, ${askedLabel} ${why}. The nearest open times are ${times}. Which one suits you?`
                    : `معلش، ${askedLabel} ${why}. أقرب مواعيد فاضية: ${times}. تحب أنهي واحد؟`;
            }
            if (match) {
                // A slot held at the same start with a different end belongs to another doctor's grid: the
                // doctor changed under the hold and the lengths do not fit (2026-12-11 round 23). Say that,
                // rather than silently re-cutting the appointment or calling the time gone.
                const heldBefore = conversation.context.proposedSlot;
                if (heldBefore?.start_at === match.start_at && heldBefore.end_at && heldBefore.end_at !== match.end_at) {
                    const lenReply = heldSlotLengthReply(activeClinic, { start_at: heldBefore.start_at, end_at: heldBefore.end_at }, conversation.context.doctorName ?? null, detectedLang);
                    if (lenReply) {
                        const day = String(match.start_at).slice(0, 10);
                        const next = listAvailableSlots(day, activeClinic, conversation.context.doctorName ?? null)
                            .filter((sl) => sl.start_at >= match.start_at)
                            .slice(0, 3)
                            .map((sl) => sl.start_at.slice(11, 16));
                        conversation.context.proposedSlot = undefined;
                        conversation.clearChoice();
                        if (next.length)
                            conversation.context.offeredSlots = { day, times: next };
                        conversation.setState("choosing_slot");
                        conversation.msgs.push({ role: "assistant", content: lenReply });
                        persistConversation(msg.phone, activeClinic.id, conversation);
                        return lenReply;
                    }
                }
                conversation.context.proposedSlot = { start_at: match.start_at, end_at: match.end_at };
                // The patient said this time back in their own message: that is the choice (2026-12-15).
                recordChoice(conversation.context, match, userText, "named");
                // A time the patient named must be bookable (2026-12-15): the slot is held and the name is
                // owed, so the rest of the turn writes it if it knows the name and the next turn completes it
                // if it does not. Before this, a named time was dropped whenever the model answered with a
                // question of its own.
                // A time the patient named must be bookable (2026-12-15): the slot is held and the engine
                // asks for the name in its own words, the way it does for every other held slot. A clinic
                // with more than one service asks which service first, in that order, so there the turn runs.
                // A time the patient named must be bookable (2026-12-15): the slot is held and the engine
                // asks for the name in its own words. A clinic with more than one service asks which service
                // first, in that order, so there the turn runs and the model's name is used if it has one.
                if (!conversation.context.name && clinicServiceNames(activeClinic).length <= 1) {
                    return askForName(conversation, msg.phone, activeClinic.id, match, detectedLang);
                }
                try {
                    await commitBooking(msg.phone, conversation.context, activeClinic);
                    conversation.setState("done");
                    conversation.context.proposedSlot = undefined;
                    conversation.context.offeredSlots = undefined;
                    const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    adoptRecentMove(conversation.context, msg.phone, appt, () => persistConversation(msg.phone, activeClinic.id, conversation));
                    const header = bookingDoneHeader(conversation.context, detectedLang);
                    return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
                }
                catch (err) {
                    if (err instanceof ServiceRequiredError) {
                        conversation.context.awaitingServiceForSlot = true;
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
        const nameOwedHere = !!conversation.context.awaitingNameForSlot &&
            !conversation.context.name;
        const answerLooksLikeAName = nameOwedHere &&
            (isValidPatientName(userText.trim()) || /^\s*(?:د\s*\.?|الدكتوره?|دكتوره?|أ\s*\.|ا\s*\.|م\s*\.)\s+/.test(userText));
        const namedInMessage = answerLooksLikeAName ? null : resolveDoctorName(activeClinic, userText);
        if (namedInMessage)
            conversation.context.doctorName = namedInMessage;
        // A doctor change while a slot is held goes through the held-slot length check, whatever else
        // the message carries (2026-12-11 round 24): «خليها مع د. سامي» used to reach the model, the
        // write refused on the different end time, and the patient was told the clinic's times had
        // changed when nothing had changed and nobody had taken the slot.
        {
            const heldNow = conversation.context.proposedSlot;
            if (heldNow && namedInMessage) {
                const lenReply = heldSlotLengthReply(activeClinic, heldNow, conversation.context.doctorName ?? null, detectedLang);
                if (lenReply) {
                    const day = heldNow.start_at.slice(0, 10);
                    const offeredTimes = listAvailableSlots(day, activeClinic, conversation.context.doctorName ?? null)
                        .filter((sl) => sl.start_at >= heldNow.start_at)
                        .slice(0, 3)
                        .map((sl) => sl.start_at.slice(11, 16));
                    conversation.context.proposedSlot = undefined;
                    if (offeredTimes.length)
                        conversation.context.offeredSlots = { day, times: offeredTimes };
                    conversation.setState("choosing_slot");
                    conversation.msgs.push({ role: "assistant", content: lenReply });
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    logger.info({ phone: maskPhone(msg.phone), doctor: conversation.context.doctorName }, "doctor change moved the held slot's length");
                    return lenReply;
                }
            }
        }
        const canonical = canonicalDoctor(activeClinic, conversation.context.doctorName);
        if (canonical)
            conversation.context.doctorName = canonical;
        else if ((activeClinic.doctors ?? []).length === 1) {
            conversation.context.doctorName = activeClinic.doctors[0].name;
        }
    }
    // A doctor the patient names that the clinic does not have is never swapped for another
    // (2026-12-11): ask which doctor instead of attributing the booking to someone they did not name.
    {
        // The patient is answering the name question with something that is a name, title and all
        // («د. أحمد»), so it is not a request for a doctor this clinic does not have (2026-12-11 round 21).
        const nameOwed = !!conversation.context.awaitingNameForSlot && !conversation.context.name;
        const answerIsName = nameOwed && isValidPatientName(userText.trim());
        // A title in front of something that is not a name («د. بكرة») is still an answer to the name
        // question, not a request for a doctor (2026-12-11 round 22).
        const answerLooksLikeName = nameOwed && (answerIsName || /^\s*(?:د\s*\.?|الدكتوره?|دكتوره?|أ\s*\.|ا\s*\.|م\s*\.)\s+/.test(userText));
        // A specialty nobody here covers is answered as a specialty, not as a name we do not have
        // (2026-12-11).
        const missingSpecialty = answerLooksLikeName ? null : missingSpecialtyMention(activeClinic, userText);
        if (missingSpecialty) {
            const list = (activeClinic.doctors ?? [])
                .map((d) => detectedLang === "en" ? englishDoctorName(d) : d.specialty ? `${d.name} (${d.specialty})` : d.name)
                .join(detectedLang === "en" ? ", " : "، ");
            const single = (activeClinic.doctors ?? []).length === 1;
            return detectedLang === "en"
                ? `We don't have a doctor for ${missingSpecialty} at this clinic. The doctor here is ${list}. ${single ? "Shall I book you with them?" : "Which one would you like?"}`
                : `مفيش عندنا دكتور تخصص ${missingSpecialty}. المتاح هنا: ${list}. ${single ? "تحب أحجزلك معاه؟" : "تحب تحجز مع مين؟"}`;
        }
        // «والدي بيتنزف ومحتاج دكتور حالاً» is an emergency, not a doctor's name (2026-12-24, probe: the
        // bleeding message was answered "we have no doctor by that name"). Nothing in a message that
        // reports bleeding or an accident is read as a doctor name.
        const emergencyMessage = /(?:نازف|نزيف|بينزف|بيتنزف|بتنزف|حادثة|إغماء|اغماء|bleeding|blood|accident|unconscious|fainted)/iu.test(userText);
        const unknownDoctor = answerLooksLikeName || emergencyMessage ? null : unknownDoctorMention(activeClinic, userText);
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
        const onlyDoctorRaw = answerLooksLikeName || emergencyMessage ? null : onlyDoctorMismatch(activeClinic, userText);
        if (onlyDoctorRaw) {
            // The English reply carries the doctor's English name: "Who is the doctor there? Is she good?"
            // came back with an Arabic name in an English sentence (2026-12-13).
            const onlyDoctor = detectedLang === "en"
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
    if ((activeClinic.doctors ?? []).length === 0 &&
        (looksLikeBookingRequest(userText) ||
            // A patient asking for a doctor or a specialty at a clinic that has none gets the same
            // sentence as a patient asking to book: "عايز دكتور عيون" used to fall through to the model
            // and come back as a greeting (2026-12-11).
            doctorMentionTail(userText) !== null ||
            conversation.state === "confirming" ||
            conversation.state === "choosing_slot" ||
            conversation.state === "collecting_details")) {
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
        }
        catch { }
        return clinicCannotBookYet(detectedLang);
    }
    // ── A day that already passed this year is not rolled into a booking silently ──
    // «5 ديسمبر» on 11 December resolved to 5 December *next year*, and the confirmation read
    // «هحجزلك الأحد 5 ديسمبر» with no year — a date a year away that reads like next week. The patient
    // is asked which they mean; nothing is offered or booked on the rolled day until they answer.
    {
        const ctx = conversation.context;
        const today = nowNaiveInZone(tz).slice(0, 10);
        const parsed = parseTargetDate(userText, tz);
        const pending = ctx.pendingRolledDate;
        if (pending && (isAffirmative(userText) || parsed?.date === pending.date)) {
            // They mean the coming one. The resolved day goes into this turn's text as an ISO date, which
            // parseTargetDate reads first, so the model, the offer and validateSlot all see one day.
            delete ctx.pendingRolledDate;
            userText = `${userText} (${pending.date})`;
            logger.info({ phone: maskPhone(msg.phone), clinic_id: activeClinic.id, day: pending.date }, "patient confirmed the rolled-over day");
        }
        else if (parsed?.rolledYear && !parsed.yearWritten) {
            ctx.pendingRolledDate = { date: parsed.date };
            const label = dateLabelWithYear(parsed.date, detectedLang, today);
            const passedDay = dateLabel(`${today.slice(0, 4)}-${parsed.date.slice(5, 10)}`, detectedLang, today);
            const reply = detectedLang === "en"
                ? `${passedDay} has already passed this year. Did you mean ${label}? Reply "yes" and I will look for times that day, or tell me the day you want.`
                : `${passedDay} اللي فات مش ممكن أحجز عليه. تقصد ${label}؟ رد بـ "أيوه" وأنا أدورلك على مواعيد اليوم ده، أو قولي اليوم اللي يناسبك.`;
            // The question goes into the transcript so the next turn knows what the "أيوه" answers.
            conversation.msgs.push({ role: "assistant", content: reply });
            persistConversation(msg.phone, activeClinic.id, conversation);
            return reply;
        }
        else if (pending) {
            // A different day, or a "no": the rolled day is dropped and this turn is read as it stands.
            delete ctx.pendingRolledDate;
        }
    }
    // ── Cancel / reschedule are code flows, not model judgement ────────────────
    // A small model answered "yes, cancel it" with a booking attempt in live testing.
    // The confirmation and the write are handled here, deterministically.
    const activeAppointment = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
    const flowLang = detectedLang;
    const apptLabel = (a) => {
        if (!a)
            return "";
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
            const h24 = clock.period === "am"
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
                const moved = conversation.context;
                if (moved.movedFrom && moved.movedTo && moved.movedTo === activeAppointment.start_at) {
                    return ensureConfirmationDetails(bookingDoneHeader(conversation.context, detectedLang), activeAppointment, activeClinic, detectedLang);
                }
                const label = apptLabel(activeAppointment);
                return flowLang === "en"
                    ? `That is your appointment already: ${label}. Would you like to keep it, move it, or cancel it?`
                    : `ده معادك المحجوز بالفعل: ${label}. تحب تسيبه زي ما هو، تغيره، ولا تلغيه؟`;
            }
        }
    }
    const ctxAny = conversation.context;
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
        if (isNegative(userText))
            ctxAny.pendingCancel = false;
    }
    if (ctxAny.pendingReschedule) {
        if (isAffirmative(userText)) {
            const target = ctxAny.pendingReschedule;
            if (activeAppointment?.id === target.appointmentId && activeAppointment.start_at === target.originalStart &&
                revalidateSlot(target, activeClinic, activeAppointment.doctor_name)) {
                await rescheduleBooking(msg.phone, target, activeClinic);
                // The confirmation for a move names both sides of it (2026-12-11 round 29). "تم تحويل
                // موعدك إلى 12:00" alone leaves the patient to work out which appointment moved, and the
                // turn that follows it used to answer as if the new time was something they already held.
                const movedHeader = flowLang === "en"
                    ? `Your appointment has been moved from ${dateLabel(target.originalStart, "en")} at ${formatTime12h(target.originalStart, "en")} to ${dateLabel(target.start_at, "en")} at ${formatTime12h(target.start_at, "en")}.`
                    : `تم تحويل موعدك من ${dateLabel(target.originalStart)} الساعة ${formatTime12h(target.originalStart)} لـ ${dateLabel(target.start_at)} الساعة ${formatTime12h(target.start_at)}.`;
                const movedAppt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                deleteSession(activeClinic.id, msg.phone);
                upsertConversationState(msg.phone, { state: "welcome", context: {} }, activeClinic.id);
                return movedAppt ? ensureConfirmationDetails(movedHeader, movedAppt, activeClinic, flowLang) : movedHeader;
            }
            ctxAny.pendingReschedule = null;
            return flowLang === "en" ? "I couldn't move that appointment. No change was made. What other time works?" : "مقدرتش أغير الموعد ده، ومفيش حاجة اتغيرت. أنهي وقت تاني يناسبك؟";
        }
        else if (isNegative(userText)) {
            ctxAny.pendingReschedule = null;
            if (!priceQuestionAsked(userText))
                return flowLang === "en" ? "Okay, your appointment is unchanged." : "تمام، موعدك زي ما هو.";
        }
        else if (isCancelIntent(userText) || priceQuestionAsked(userText)) {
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
    let draft = ctxAny.rescheduleDraft;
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
    if (draft && !changeIntent && !asked && !clock)
        ctxAny.rescheduleDraft = draft = null;
    if (!ctxAny.pendingCancel && !ctxAny.pendingReschedule && (changeIntent || draft)) {
        if (!activeAppointment) {
            ctxAny.rescheduleDraft = null;
            return flowLang === "en" ? "I couldn't find an active appointment to move." : "مفيش موعد قائم على الرقم ده أقدر أغيره.";
        }
        const pickedDay = asked?.date ?? draft?.day ?? null;
        const weekday = namedWeekday(destination);
        const storeDraft = (day) => {
            ctxAny.rescheduleDraft = { appointmentId: activeAppointment.id, day, until: draft?.until ?? nowMs + 120_000, turnsLeft: draft ? draft.turnsLeft - 1 : 2 };
            ctxAny.pendingReschedule = null;
        };
        if (!pickedDay || (asked && weekday !== null && new Date(`${asked.date}T00:00:00Z`).getUTCDay() !== weekday)) {
            storeDraft(null);
            return flowLang === "en" ? "What date would you like to move your appointment to?" : "تحب تنقل موعدك لأنهي يوم؟";
        }
        const slots = listAvailableSlots(pickedDay, activeClinic, activeAppointment.doctor_name);
        const sameClock = ({ start_at }) => {
            if (!clock)
                return false;
            const h = Number(start_at.slice(11, 13));
            const m = Number(start_at.slice(14, 16));
            if (m !== clock.minute)
                return false;
            if (clock.period === "am")
                return h === clock.hour % 12;
            if (clock.period === "pm")
                return h === clock.hour % 12 + 12;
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
            .filter(s => clock || !/الصبح|صباح|morning/i.test(destination) || Number(s.start_at.slice(11, 13)) < 12)
            .slice(0, 3);
        storeDraft(suggestions.length ? pickedDay : null);
        if (!suggestions.length) {
            return flowLang === "en" ? "No matching opening. Your original appointment is unchanged. What other day works for you?" : "مفيش ميعاد مناسب. موعدك الحالي زي ما هو. أنهي يوم تاني يناسبك؟";
        }
        const times = suggestions.map(s => formatTime12h(s.start_at, flowLang)).join(flowLang === "en" ? ", " : "، ");
        const label = dateLabel(`${pickedDay}T00:00:00`, flowLang);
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
                    if (!priceQuestionAsked(normalizePriceText(userText)))
                        return "";
                    const said = normalizeArabicLetters(userText);
                    const rows = [];
                    for (const name of offeredNames) {
                        const words = normalizeArabicLetters(name).split(/\s+/).filter((w) => w.length >= 3);
                        const englishWords = toEnglishService(name).toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
                        const saidLower = userText.toLowerCase();
                        // «بكام الكشف والتنظيف؟» names the checkup as «الكشف», and an English patient says
                        // "checkup": match on any word of either name (2026-12-13).
                        if (!words.length && !englishWords.length)
                            continue;
                        const mentioned = words.some((w) => said.includes(w)) || englishWords.some((w) => saidLower.includes(w));
                        if (!mentioned)
                            continue;
                        const price = priceFacts(activeClinic).find((row) => normalizeArabicLetters(row.label).includes(words[0]) || normalizeArabicLetters(row.label) === normalizeArabicLetters(name));
                        if (!price || price.price === null)
                            continue;
                        const amount = detectedLang === "en" ? `${price.price} ${price.currency}` : `${price.price} ${currencyAr(price.currency)}`;
                        rows.push(detectedLang === "en" ? `The ${toEnglishService(name)} is ${amount}.` : `${name} بـ ${amount}.`);
                    }
                    return rows.join(" ");
                })();
                const reply = detectedLang === "en"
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
        // A bare hour is ambiguous, not absent (2026-12-15): ask which half of the day, hold nothing,
        // book nothing. This runs before any slot resolution so the hour cannot be read as 05:00.
        const bareHour = ambiguousHour(userText);
        // Only when no list is on the table: with a list live, a bare number is the patient choosing from
        // it, and the list path owns that turn (2026-12-15).
        const listLive = (conversation.context.offeredSlots?.times ?? []).length > 0;
        if (bareHour !== null && !listLive && namesClockTime(userText)) {
            // Ambiguous only if the clinic can serve both readings. «at 5» in a clinic open 09:00-21:00 is
            // 5 PM and nothing else, so the hour is taken rather than questioned; when both 5 and 17 exist,
            // the patient is asked. Reading it as 05:00 and then answering with an unrelated list is the
            // live defect this replaces (2026-12-15).
            const dayGuess = parseTargetDate(userText, tz)?.date ?? todayInZone(tz);
            const grid = templateSlots(activeClinic, dayGuess, conversation.context.doctorName ?? null).map((s2) => s2.start_at.slice(11, 16));
            const pad = (n) => String(n).padStart(2, "0");
            const amOpen = grid.includes(`${pad(bareHour)}:00`);
            const pmOpen = bareHour + 12 <= 23 && grid.includes(`${pad(bareHour + 12)}:00`);
            if (amOpen && pmOpen) {
                const reply = detectedLang === "en"
                    ? `${bareHour} in the morning or ${bareHour} in the afternoon?`
                    : `الساعة ${bareHour} الصبح ولا بعد الضهر؟`;
                conversation.context.proposedSlot = undefined;
                conversation.context.chosenSlot = undefined;
                conversation.msgs.push({ role: "user", content: userText }, { role: "assistant", content: reply });
                persistConversation(msg.phone, targetClinicId, conversation);
                return reply;
            }
            if (pmOpen && !amOpen) {
                // Only one reading is bookable: mark the hour as the afternoon one, in place, so the resolver
                // reads 17:00 rather than 05:00. Appending at the end left the number followed by the
                // sentence's own question mark, which the period matcher could not see.
                userText = userText.replace(new RegExp(`(^|[^\\d])(\\d{1,2})(?![\\d:])`), (_m, pre, n) => `${pre}${n} ${detectedLang === "en" ? "pm" : "مساءً"}`);
            }
        }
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
            // A held request is the patient's, and a re-ask to book does not release it (2026-12-15).
            // «انا عاوز احجز كشف» after naming 6 PM tomorrow used to resolve the day to today, which made
            // the held 18:00 invisible, cleared the choice and offered tonight's last slot instead. The
            // held day now wins whenever the message names no day and the held slot is not in the past.
            const heldDay = held && held.start_at.slice(0, 10) >= todayInZone(tz) ? held.start_at.slice(0, 10) : null;
            const wantedDay = requestedDay ?? (selectedDoctorNow ? parseTargetDate(lastPatient, tz)?.date : null) ??
                (heldDay ?? ((periodOnly || !asksForOpenings) ? offered?.day ?? parseTargetDate(lastPatient, tz)?.date : null));
            const today = todayInZone(tz);
            let day = wantedDay ?? today;
            const inPeriod = (slot) => !period || slotPeriod(slot.start_at) === period;
            let slots = listAvailableSlots(day, activeClinic, doctor).filter(inPeriod);
            if (!wantedDay && !slots.length) {
                const earliest = listMultiDayAvailableSlots(today, 14, activeClinic, doctor).find(d => d.slots.some(inPeriod));
                if (earliest) {
                    day = earliest.date;
                    slots = earliest.slots.filter(inPeriod);
                }
            }
            const label = dateLabel(day, detectedLang);
            const previouslyOffered = !asksForOpenings && offered?.day === day
                ? slots.filter((slot) => offered.times.includes(slot.start_at.slice(11, 16))) : [];
            // A request the patient named and still holds answers the re-ask (2026-12-15): the reply is
            // about that time, not the first three free slots of the day. Without this, the held 6 PM
            // stayed recorded while the bot answered with a morning ladder over it.
            const namedChoice = conversation.context.chosenSlot;
            const stillFree = (at) => !!at && at.slice(0, 10) === day ? slots.find((slot) => slot.start_at === at) : undefined;
            const single = stillFree(held?.start_at) ||
                stillFree(namedChoice?.source === "named" ? namedChoice.start_at : undefined) ||
                previouslyOffered[0];
            let reply;
            ctxAny.awaitingNameForSlot = false;
            conversation.context.proposedSlot = undefined;
            conversation.context.offeredSlots = undefined;
            conversation.setState("choosing_slot");
            if (single) {
                conversation.context.proposedSlot = { start_at: single.start_at, end_at: single.end_at };
                conversation.setState("confirming");
                const time = formatTime12h(single.start_at, detectedLang);
                if (periodOnly && period) {
                    const shift = detectedLang === "en" ? `the ${period}` : { morning: "الصبح", afternoon: "بعد الضهر", evening: "بالليل" }[period];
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
                }
                else {
                    reply = detectedLang === "en" ? `Shall I book ${label} at ${time} for you?` : `أحجزلك ${label} الساعة ${time}؟`;
                }
            }
            else if (slots.length > 0) {
                const set = slots.slice(0, 3);
                conversation.context.offeredSlots = { day, times: set.map((slot) => slot.start_at.slice(11, 16)) };
                conversation.clearChoice();
                const times = set.map((slot) => formatTime12h(slot.start_at, detectedLang)).join(detectedLang === "en" ? ", " : "، ");
                reply = detectedLang === "en" ? `I have ${times} on ${label}. Which time suits you?` : `${label} عندي ${times}. أنهي وقت يناسبك؟`;
            }
            else {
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
    const ctxHanded = conversation.context;
    if ((ctxHanded.handedOff || ctxHanded.nameLoopHandedOff) &&
        isValidPatientName(userText.trim()) &&
        !namesClockTime(userText) &&
        !dayPhraseOnly(userText)) {
        return freshLine(detectedLang === "en"
            ? "I've passed this to the clinic team — someone will reply here."
            : "بعتّ رسالتك لفريق العيادة وهيرد عليك حد هنا.", lastAssistantAtTurnStart, detectedLang);
    }
    // Pre-process user text to capture patient name ONLY if explicitly stated or asked
    const trimmedText = userText.trim();
    let capturedNameThisTurn = false;
    if (trimmedText && !conversation.context.name) {
        // 1. Explicit naming statement: "اسمي أحمد", "my name is John", "أنا سارة", "I am Alex"
        const explicitPrefixMatch = trimmedText.match(/^(?:اسمي\s+|انا\s+|أنا\s+|my name is\s+|i am\s+|i'm\s+)([ء-يa-zA-Z\s]{2,30})$/i);
        // 2. Or was the user explicitly asked for their name in the last turn?
        const lastAssistantMsg = conversation.msgs.filter(m => m.role === 'assistant').slice(-1)[0]?.content || "";
        const wasAskedForName = /(?:الاسم|اسمك|اسم حضرتك|ما هو اسمك|باسم مين|اسم مين|your name|what name|what is your name)/i.test(lastAssistantMsg);
        // A time in the message is the patient choosing that time, whatever else the message says
        // (2026-12-13: "Mona, 4 pm" booked the time the engine was holding instead of 4 pm).
        const statedClock = statedClockTime(trimmedText);
        const FILLER = /^(?:actually|no|wait|make it|yes|yeah|ok|okay|please|instead|sorry|hi|hello|خليها|خلي|خليه|لا|تمام|طيب|بس|أقصد|اقصد|ماشي|أيوه|ايوه|لو سمحت)$/i;
        // With a time in the message, the name is what is left once the time and the filler are removed.
        const namePart = (() => {
            if (!statedClock)
                return trimmedText;
            return trimmedText
                .replace(/\d{1,2}(?::\d{2})?\s*(?:am|pm|ص|م|مساءً|مساء|صباحاً|صباح)?/gi, " ")
                .replace(/[،,]/g, " ")
                .replace(/\b(?:actually|no|wait|make it|yes|yeah|ok|okay|please|instead)\b/gi, " ")
                .replace(/(?:لا خلاص|خلاص|لا|تمام|طيب|بس|أقصد|اقصد|خليها|خلي|خليه|ماشي)/g, " ")
                .replace(/\s+/g, " ")
                .trim();
        })();
        let candidateName = null;
        if (explicitPrefixMatch) {
            candidateName = explicitPrefixMatch[1].trim();
        }
        else if (wasAskedForName) {
            candidateName = namePart;
        }
        else if (/(?:متاح|available)/iu.test(lastAssistantMsg) &&
            /^[ء-يa-zA-Z\s]{2,30}$/.test(namePart) &&
            !namesClockTime(namePart) &&
            !isBareYes(namePart)) {
            // A bare name answering a reply that said the time is available (2026-12-13 live: «موعد الساعة
            // 6:00 مساءً غداً متاح بكل سرور.» then «أحمد» — the name was never captured, nothing was booked,
            // and the patient was asked to reply "yes" to a time they had already chosen).
            candidateName = namePart;
        }
        // A bare yes, or a filler word, is not a name (2026-12-11, 2026-12-13): "actually 4 pm" stored the
        // patient as "actually", and that lands in the clinic's record.
        if (candidateName && (isBareYes(candidateName) || FILLER.test(candidateName.trim())))
            candidateName = null;
        if (candidateName && isValidPatientName(candidateName)) {
            conversation.context.name = candidateName;
            capturedNameThisTurn = true;
            try {
                upsertCustomer({ phone: msg.phone, name: candidateName, language: detectedLang }, activeClinic.id);
            }
            catch { }
        }
        // The patient's own time wins over anything the engine was holding: they are correcting it, and a
        // correction is the most ordinary thing in a booking (2026-12-13).
        if (statedClock) {
            const history = (conversation.context.history ?? []).slice(-8);
            let day = parseTargetDate(trimmedText, tz)?.date ?? null;
            for (let i = history.length - 1; !day && i >= 0; i -= 1) {
                day = parseTargetDate(String(history[i]?.content ?? ""), tz)?.date ?? null;
            }
            const heldDay = conversation.context.proposedSlot?.start_at?.slice(0, 10) ?? null;
            const offeredDay = conversation.context.offeredSlots?.day ?? null;
            if (!day && /\btomorrow\b/i.test(trimmedText)) {
                day = new Date(Date.parse(`${todayInZone(tz)}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
            }
            day = day ?? heldDay ?? offeredDay;
            if (day) {
                const slot = slotAt(day, statedClock, activeClinic);
                if (revalidateSlot(slot, activeClinic, conversation.context.doctorName ?? null)) {
                    conversation.context.proposedSlot = slot;
                    // The patient named this time in their own message, so it is their choice from here on
                    // (2026-12-15). Without this the hold was anonymous and the name that followed had no
                    // recorded choice to complete.
                    recordChoice(conversation.context, slot, trimmedText, "named");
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
        const lastAssistant = conversation.msgs.filter((m) => m.role === "assistant").slice(-1)[0]?.content || "";
        // When the last turn itself asked for the name, the name step is already running and owns the
        // confirmation that follows. This path only catches the stranded case, where nothing asked.
        const askedForName = /(?:الاسم|اسمك|اسم حضرتك|ما هو اسمك|your name|what is your name)/i.test(lastAssistant);
        const ctxName = conversation.context;
        // Only a slot the engine itself is holding, never the first line of a printed list: on the
        // refused-treatment turn the model printed a list and said nothing about the treatment, and the
        // first time on it would have been written as a booking nobody chose (round34).
        // The time on the table is the one the engine last told this patient was available: the hold it
        // kept, or the clock time in its own last reply, on the day the patient asked for (2026-12-13
        // live — the model affirmed «الساعة 6:00 مساءً ... متاحة» and the hold had been cleared).
        // The recorded choice counts as on the table (2026-12-15): it is a time the patient named
        // themselves, so a name that follows completes it even when the model's reply carried no slot.
        let nameSlot = ctxName.proposedSlot ??
            getConversationState(msg.phone, activeClinic.id)?.context
                ?.proposedSlot ??
            (ctxName.chosenSlot ? { start_at: ctxName.chosenSlot.start_at, end_at: ctxName.chosenSlot.end_at } : undefined);
        // A slot has to be on the table in the conversation, not only in the engine's context: on the
        // refused-treatment turn the model held a slot and said only «تمام.», and a name after it was
        // written as a booking for a treatment the clinic never offered (round34).
        const slotOnTheTable = /(?:متاح|available|\d{1,2}:\d{2}|الساعة\s*\d)/i.test(lastAssistant);
        // A name is not a choice of time (2026-12-15, final acceptance). The live failure: a patient was
        // told 5:00, 6:00 and 6:30 were free, said "book it anyway", then gave a name — and the engine
        // wrote 5:00, the first of the list. The name completes a time the patient really chose: the one
        // the flow recorded when they picked it, or one their own messages name. Nothing else.
        const heldClock = String(nameSlot?.start_at ?? "").slice(11, 16);
        const patientNamedHeld = !!heldClock &&
            (statedClockTime(userText) === heldClock);
        // A name turn completes an existing recorded choice or asks which time; it never records one
        // (2026-12-15). It used to treat a time the patient had named on an earlier turn as their
        // choice here, which is how "yes book it anyway" plus a name wrote a time the conversation had
        // already refused — and on the day the offer list had drifted to.
        // The record is persisted so a later turn can read it, so read it from the stored row too: the
        // in-memory context is not always the object the earlier turn wrote (2026-12-15).
        const storedChoice = getConversationStateAnyForm(msg.phone, activeClinic.id)?.context?.chosenSlot;
        if (!ctxName.chosenSlot && storedChoice)
            ctxName.chosenSlot = storedChoice;
        const chosenHere = !!nameSlot && ctxName.chosenSlot?.start_at === nameSlot.start_at;
        if (!ctxName.awaitingNameForSlot &&
            !ctxName.awaitingServiceForSlot &&
            slotOnTheTable &&
            nameSlot &&
            !chosenHere) {
            // The time on the table was never the patient's: a name does not choose it. Ask which one,
            // from the times the engine actually offered (2026-12-15, final acceptance).
            const ask = askWhichTimeReply(activeClinic, nameSlot, ctxName.offeredSlots, conversation.context.doctorName ?? null, detectedLang);
            conversation.clearChoice();
            conversation.msgs.push({ role: "assistant", content: ask });
            persistConversation(msg.phone, activeClinic.id, conversation);
            logger.info({ phone: maskPhone(msg.phone), slot: nameSlot.start_at }, "a name arrived for a time nobody chose — asking which time");
            return ask;
        }
        if (!ctxName.awaitingNameForSlot &&
            !ctxName.awaitingServiceForSlot &&
            slotOnTheTable &&
            nameSlot &&
            chosenHere) {
            try {
                ctxName.proposedSlot = nameSlot;
                await commitBooking(msg.phone, conversation.context, activeClinic);
                conversation.setState("done");
                conversation.context.offeredSlots = undefined;
                ctxName.proposedSlot = undefined;
                const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                persistConversation(msg.phone, activeClinic.id, conversation);
                adoptRecentMove(conversation.context, msg.phone, appt, () => persistConversation(msg.phone, activeClinic.id, conversation));
                const header = bookingDoneHeader(conversation.context, detectedLang);
                return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
            }
            catch (err) {
                if (err instanceof SlotChoiceRequiredError) {
                    const ask = askWhichTimeReply(activeClinic, nameSlot, ctxName.offeredSlots, conversation.context.doctorName ?? null, detectedLang);
                    conversation.clearChoice();
                    conversation.msgs.push({ role: "assistant", content: ask });
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    return ask;
                }
                if (err?.name !== "AppointmentConflictError") {
                    logger.warn({ phone: maskPhone(msg.phone), err: err?.message }, "name-turn write failed");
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
        const ctxYes = conversation.context;
        // A patient who says "أيوه" again after the booking was written already has it: answering with
        // a fresh booking attempt made one patient three appointments in the measured run (2026-12-11).
        if (conversation.state === "done" && isBareYes(userText)) {
            const mine = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
            if (mine) {
                // The appointment is here because this conversation moved it (2026-12-11 round 28): confirm
                // the move, with both days when the day changed, instead of "you already have one".
                const moved = conversation.context;
                if (moved.movedFrom && moved.movedTo && moved.movedTo === mine.start_at) {
                    return ensureConfirmationDetails(bookingDoneHeader(conversation.context, detectedLang), mine, activeClinic, detectedLang);
                }
                const label = `${dateLabel(mine.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(mine.start_at, detectedLang)}`;
                return detectedLang === "en"
                    ? `You already have an appointment: ${label}. That is your own booking, so nothing new was created. Would you like to move it or cancel it?`
                    : `انت عندك معاد محجوز بالفعل: ${label}. ده حجزك انت، فمفيش حجز جديد اتضاف. تحب تحوله لوقت تاني ولا تلغيه؟`;
            }
        }
        // A stray number after a completed booking is a follow-up, not a menu choice (2026-12-15, live
        // Arabic: a lone «2» after the confirmation got «مش فاهم قصدك برقم 2» — the bot disowning a number
        // it had itself asked for). With a booking in hand the answer is the booking and its options.
        {
            const mineNow = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
            const bareNumber = /^\s*(?:رقم\s*)?[0-9٠-٩]{1,2}\s*[.؟!]?\s*$/.test(normalizeArabicLetters(userText));
            const listOnTheTable = !!conversation.context.offeredSlots?.times?.length;
            if (mineNow && bareNumber && !listOnTheTable) {
                const label = `${dateLabel(mineNow.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(mineNow.start_at, detectedLang)}`;
                return detectedLang === "en"
                    ? `Your appointment is booked: ${label}. There is no list to pick from now. If you want to move or cancel it, tell me.`
                    : `حجزك مؤكد: ${label}. مفيش قائمة اختيارات دلوقتي. لو تحب تغيّره أو تلغيه قولّي.`;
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
                    ...(persistedState?.context?.history ?? []),
                    ...(conversation?.msgs ?? []),
                ];
                const prevAssistant = [...recent].reverse().find((m) => m.role === "assistant")?.content ?? "";
                const appointmentIsTheSubject = /موعدك|حجزك|تم حجز|الحجز بتاعك|your appointment|your booking|booking is confirmed/i.test(prevAssistant);
                if (!appointmentIsTheSubject) {
                    return detectedLang === "en"
                        ? "You're welcome. Anything else I can help with?"
                        : "العفو، تحت أمرك في أي حاجة تانية؟";
                }
                const label = `${dateLabel(mineNow.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(mineNow.start_at, detectedLang)}`;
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
        if (ctxYes.awaitingNameForSlot &&
            !conversation.context.name &&
            isValidPatientName(userText.trim()) &&
            !dayPhraseOnly(userText)) {
            conversation.context.name = userText.trim();
            try {
                upsertCustomer({ phone: msg.phone, name: conversation.context.name, language: detectedLang }, activeClinic.id);
            }
            catch { }
        }
        // A held slot waits for a name, not for a model proposal (2026-12-11 round 20). An answer the
        // validator refused — «تمام الدين» before the list matched whole messages, or any other sentence
        // — fell through to the model, which re-proposed the held slot and booked it as «مريض».
        // A patient who asks for another day or time while the name is owed is asking for that, not
        // answering the name question (2026-12-11 round 21): the held slot was swallowed four times and
        // the copy promised «قولي وأنا أظبطه» while nothing happened. The held slot is dropped and the
        // turn is handled as the request it is.
        const heldStart = ctxYes.proposedSlot?.start_at;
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
        const wantsOtherDay = !answerIsTheName && !answerHasTitle && !!askedDay && !!heldStart && askedDay.date !== heldStart.slice(0, 10);
        const wantsOtherTime = !!askedTime24 && !!heldStart && askedTime24 !== heldStart.slice(11, 16);
        // A time the patient states while the slot is held is handled here, not left to the model
        // (2026-12-11 round 22): «خليها 12:00» got a bare «تمام» and no time at all.
        if (wantsOtherTime && ctxYes.awaitingNameForSlot && heldStart && !conversation.context.name) {
            const day = heldStart.slice(0, 10);
            const moved = listAvailableSlots(day, activeClinic, conversation.context.doctorName ?? null).find((sl) => sl.start_at.slice(11, 16) === askedTime24);
            if (moved) {
                ctxYes.proposedSlot = { start_at: moved.start_at, end_at: moved.end_at };
                ctxYes.nameAskCount = Number(ctxYes.nameAskCount ?? 0) + 1;
                persistConversation(msg.phone, activeClinic.id, conversation);
                const when = `${dateLabel(moved.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(moved.start_at, detectedLang)}`;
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
        if (ctxYes.awaitingNameForSlot &&
            !conversation.context.name &&
            !isBareYes(userText) &&
            !isCancelIntent(userText) &&
            !isRescheduleIntent(userText)) {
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
                const heldNow = ctxYes.proposedSlot;
                if (heldNow?.start_at) {
                    const when = `${dateLabel(heldNow.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(heldNow.start_at, detectedLang)}`;
                    const ask = nameReask(detectedLang, ctxYes.nameAskCount - 1);
                    return detectedLang === "en" ? `I'll book ${when}. ${ask}` : `هحجزلك ${when}. ${ask}`;
                }
            }
            return nameReask(detectedLang, ctxYes.nameAskCount - 1);
        }
        // A hold is not a choice (2026-12-15). The name completes a time the patient already chose; a slot
        // the engine merely held — recovered after a glitch, or picked by the model — is not theirs, and
        // the name must not turn it into a booking. It has to be the recorded choice.
        const heldSlot = ctxYes.awaitingNameForSlot &&
            conversation.context.name &&
            !!ctxYes.proposedSlot?.start_at &&
            ctxYes.chosenSlot?.start_at === ctxYes.proposedSlot.start_at
            ? ctxYes.proposedSlot
            : undefined;
        const lastBotLine = [...(conversation.msgs ?? [])].reverse().find((m) => m.role === "assistant" && String(m.content ?? "").trim())
            ?.content ?? null;
        const botPrintedAList = clockTimesIn(lastBotLine).length > 1;
        // A number that answers a question the bot just asked is never small talk (2026-12-15, live
        // Arabic: the bot asked «أحجزلك الساعة 6:00؟» and «2» got "anything else?"). When a list is on the
        // table and the number does not point at a time on it, the patient is shown the numbered list
        // again instead of being dropped.
        {
            const bareNumber = /^\s*(?:رقم\s*)?[0-9٠-٩]{1,2}\s*[.؟!]?\s*$/.test(normalizeArabicLetters(userText));
            if (bareNumber &&
                (ctxYes.offeredSlots?.times?.length ?? 0) > 0 &&
                !bareNumberPick(userText, ctxYes.offeredSlots, activeClinic, conversation.context.doctorName ?? null)) {
                const ask = askWhichTimeReply(activeClinic, null, ctxYes.offeredSlots, conversation.context.doctorName ?? null, detectedLang, true);
                conversation.setState("choosing_slot");
                conversation.msgs.push({ role: "assistant", content: ask });
                persistConversation(msg.phone, activeClinic.id, conversation);
                logger.info({ phone: maskPhone(msg.phone), said: userText }, "a number that matched no time on the list — showing the numbered list");
                return ask;
            }
        }
        const numberedPick = bareNumberPick(userText, ctxYes.offeredSlots, activeClinic, conversation.context.doctorName ?? null);
        if (numberedPick) {
            // The number is the patient naming a time, so it books here: nothing else in the turn may spend
            // or clear a choice the patient has just written (2026-12-15).
            recordChoice(conversation.context, numberedPick, userText, "named", ctxYes.offeredSlots);
            conversation.context.proposedSlot = numberedPick;
            // The time is settled now, so the name is the only thing left, and it is asked for here rather
            // than before (2026-12-15): the record holds the patient's own number, so the name completes it.
            if (!conversation.context.name) {
                ctxYes.awaitingNameForSlot = true;
                conversation.setState("collecting_details");
                persistConversation(msg.phone, activeClinic.id, conversation);
                const when = `${dateLabel(numberedPick.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(numberedPick.start_at, detectedLang)}`;
                const question = detectedLang === "en"
                    ? `I'll book ${when}. What name shall I put on the appointment?`
                    : `هحجزلك ${when}. اسم حضرتك إيه؟`;
                conversation.msgs.push({ role: "assistant", content: question });
                return question;
            }
            try {
                await commitBooking(msg.phone, conversation.context, activeClinic);
                conversation.setState("done");
                ctxYes.offeredSlots = undefined;
                conversation.context.proposedSlot = undefined;
                persistConversation(msg.phone, activeClinic.id, conversation);
                const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                const header = bookingDoneHeader(conversation.context, detectedLang);
                logger.info({ phone: maskPhone(msg.phone), slot: numberedPick.start_at }, "booked the time the patient numbered");
                return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
            }
            catch (err) {
                if (!(err instanceof SlotChoiceRequiredError) && err?.name !== "AppointmentConflictError") {
                    logger.warn({ phone: maskPhone(msg.phone), err: err?.message }, "the numbered time did not book");
                }
            }
        }
        const choice = numberedPick
            ? { slot: numberedPick, source: "named" }
            : heldSlot
                ? { slot: heldSlot, source: "held" }
                : bareYesChoice(conversation.state, ctxYes.proposedSlot, ctxYes.offeredSlots, activeClinic, conversation.context.doctorName ?? null, userText, lastBotLine);
        // A bare yes to a list of times chooses nothing (2026-12-15, final acceptance). The patient was
        // told 5:00, 6:00 and 6:30 were free, said "book it anyway" — and the engine booked 5:00, the
        // first of them. Nothing is held, so the answer is the question: which one?
        {
            const openTimes = ctxYes.offeredSlots?.times ?? [];
            // A patient who answers the same question with a yes a second time gets a numbered list instead
            // of the same sentence (2026-12-15, live Arabic loop).
            const askedAlready = /تحب أنهي وقت|Which time suits you|تحب أنهي واحد|اكتبلي رقم الوقت|Send the number/i.test(String(lastBotLine ?? ""));
            if (!choice &&
                !heldSlot &&
                isBareYes(userText) &&
                openTimes.length > 1 &&
                (botPrintedAList || !ctxYes.proposedSlot || askedAlready)) {
                // A patient who keeps affirming gets a different sentence each time, and after three tries the
                // chat goes to the staff rather than round again (2026-12-15: a patient who only said «أيوه»
                // was asked which time, then which time again, and never booked). The count belongs to a run of
                // affirmations only, and only to this question.
                const askCount = Number(ctxYes.whichTimeAskCount ?? 0) + 1;
                ctxYes.whichTimeAskCount = askCount;
                if (askCount > 3) {
                    ctxYes.whichTimeAskCount = 0;
                    conversation.clearChoice();
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    return queueMissingInformation(msg, detectedLang);
                }
                const lead = askCount === 1
                    ? ""
                    : detectedLang === "en"
                        ? askCount === 2
                            ? "Sorry, to be clear: "
                            : "One more time: "
                        : askCount === 2
                            ? "معلش، أوضح تاني: "
                            : "آخر مرة: ";
                const ask = lead +
                    askWhichTimeReply(activeClinic, ctxYes.proposedSlot, ctxYes.offeredSlots, conversation.context.doctorName ?? null, detectedLang, askCount > 1);
                ctxYes.proposedSlot = undefined;
                conversation.clearChoice();
                conversation.setState("choosing_slot");
                conversation.msgs.push({ role: "assistant", content: ask });
                persistConversation(msg.phone, activeClinic.id, conversation);
                logger.info({ phone: maskPhone(msg.phone), offered: openTimes.length }, "a bare yes to a list of times — asking which one");
                return ask;
            }
        }
        // A yes to a time that has gone is answered, never quietly redirected to the next one.
        // A bare yes answers the ONE time on the table (2026-12-15). The first time of a printed list is
        // not on the table: taking it asked the patient «أحجزلك ... الساعة 5:00؟» for a time they never
        // named, and the Arabic run never got past that confirmation.
        const singleOfferedTime = (ctxYes.offeredSlots?.times?.length ?? 0) === 1 ? ctxYes.offeredSlots?.times?.[0] : undefined;
        const askedAbout = choice === null && isBareYes(userText)
            ? ctxYes.proposedSlot ??
                (singleOfferedTime
                    ? slotAt(String(ctxYes.offeredSlots.day), singleOfferedTime, activeClinic)
                    : undefined)
            : undefined;
        if (choice || askedAbout) {
            const yesSlot = choice?.slot ?? askedAbout;
            // A doctor change while the slot was held, where the two doctors keep different appointment
            // lengths (2026-12-11 round 23): the held end time belongs to the other doctor's grid, so the
            // write would refuse with "that time has gone" — which reads as another patient taking it.
            // Nothing was taken. Say what actually happened and re-offer the new doctor's own times.
            {
                const lenReply = heldSlotLengthReply(activeClinic, yesSlot, conversation.context.doctorName ?? null, detectedLang);
                if (lenReply) {
                    conversation.context.proposedSlot = undefined;
                    conversation.setState("choosing_slot");
                    conversation.msgs.push({ role: "assistant", content: lenReply });
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    logger.info({ phone: maskPhone(msg.phone), doctor: conversation.context.doctorName }, "held slot length differs on the new doctor");
                    return lenReply;
                }
            }
            const when = `${dateLabel(yesSlot.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(yesSlot.start_at, detectedLang)}`;
            // The slot is held while the turn still reaches the model (2026-12-11 round 22): the model may
            // know the patient's name already, and asking here threw that away — a patient who gave a name
            // on the model side was asked for it again, and a script that then said yes got nothing
            // written. The post-model guard asks for the name when nothing came back.
            let heldForName = false;
            if (choice && !conversation.context.name) {
                ctxYes.proposedSlot = yesSlot;
                // The patient agreed to this one time: record it here, where the machine accepts it, so the
                // name that comes next has a choice to complete rather than a bare hold (2026-12-15).
                recordChoice(conversation.context, yesSlot, userText, choiceSourceKeeping(conversation.context, yesSlot, userText));
                ctxYes.awaitingNameForSlot = true;
                conversation.setState("collecting_details");
                persistConversation(msg.phone, activeClinic.id, conversation);
                heldForName = true;
            }
            if (heldForName) {
                // nothing else in this block: the model call below decides, and the guard after it asks.
            }
            else if (choice) {
                ctxYes.awaitingNameForSlot = false;
                ctxYes.proposedSlot = yesSlot;
                recordChoice(conversation.context, yesSlot, userText, choiceSourceKeeping(conversation.context, yesSlot, userText));
                let wrote = false;
                try {
                    await commitBooking(msg.phone, conversation.context, activeClinic);
                    wrote = true;
                }
                catch (err) {
                    // A multi-service clinic asks before it writes (2026-12-11 round 23): the slot stays held
                    // and the patient is asked which service, never an apology for a turn that did nothing.
                    if (err?.name === "NameRequiredError") {
                        const held = conversation.context.proposedSlot;
                        // The day phrase the model tried to use as the name is the patient's actual question.
                        if (dayPhraseOnly(userText)) {
                            conversation.context.proposedSlot = undefined;
                            persistConversation(msg.phone, activeClinic.id, conversation);
                            return dayQuestion(userText, detectedLang);
                        }
                        if (held)
                            return askForName(conversation, msg.phone, activeClinic.id, held, detectedLang);
                    }
                    if (err instanceof ServiceRequiredError) {
                        const list = err.options
                            .map((o) => (detectedLang === "en" ? toEnglishService(o) : o))
                            .join(detectedLang === "en" ? " or " : " ولا ");
                        ctxYes.awaitingServiceForSlot = true;
                        ctxYes.awaitingNameForSlot = false;
                        conversation.setState("collecting_details");
                        persistConversation(msg.phone, activeClinic.id, conversation);
                        const when = `${dateLabel(yesSlot.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(yesSlot.start_at, detectedLang)}`;
                        const question = detectedLang === "en"
                            ? `Before I book ${when}: which service is the appointment for, ${list}?`
                            : `قبل ما أحجز ${when}: الموعد لأي خدمة، ${list}؟`;
                        conversation.msgs.push({ role: "assistant", content: question });
                        return question;
                    }
                    // Only a slot that went in the meantime is handled here; anything else is a real failure.
                    if (err?.name !== "AppointmentConflictError")
                        throw err;
                    const lenReply = heldSlotLengthReply(activeClinic, yesSlot, conversation.context.doctorName ?? null, detectedLang);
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
                    adoptRecentMove(conversation.context, msg.phone, appt, () => persistConversation(msg.phone, activeClinic.id, conversation));
                    const header = bookingDoneHeader(conversation.context, detectedLang);
                    return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
                }
            }
            // The time went while the patient was saying yes: say what actually happened and offer the
            // next real openings. Every one of these used to be told as «اتحجز قبل رسالتك بلحظة», a race
            // with another patient, even when nothing had been taken and the clinic's own schedule had
            // moved (2026-12-11).
            const goneClinic = getClinicById(activeClinic.id) ?? activeClinic;
            const gone = slotGoneReason({ start_at: yesSlot.start_at, end_at: yesSlot.end_at }, goneClinic, conversation.context.doctorName ?? null);
            const goneWhy = gone === "taken"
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
            }
            else {
                conversation.setState("choosing_slot");
                ctxYes.proposedSlot = undefined;
                ctxYes.awaitingNameForSlot = false;
                const day = String(yesSlot.start_at).slice(0, 10);
                const pool = listAvailableSlots(day, getClinicById(activeClinic.id) ?? activeClinic, conversation.context.doctorName ?? null).filter((s2) => s2.start_at !== yesSlot.start_at);
                // Re-offer around the hour the patient asked for, not from the start of the day (2026-12-11
                // round 25): a 11:00 refusal used to come back with 9:00, 9:30, 10:00.
                const afterAsked = pool.filter((s2) => s2.start_at >= yesSlot.start_at);
                const next = (afterAsked.length ? afterAsked : pool).slice(0, 3);
                if (next.length)
                    ctxYes.offeredSlots = { day, times: next.map((s2) => s2.start_at.slice(11, 16)) };
                // The list is the question now; nothing on it is the patient's choice yet (2026-12-15).
                conversation.clearChoice();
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
        if (said)
            conversation.context.patientService = said;
    }
    let result;
    try {
        result = await conversation.handle(userText);
    }
    catch (err) {
        // A multi-service clinic will not write a booking until the service is known (2026-12-11 round
        // 23). The slot stays held while the patient answers; the next turn resolves the service and
        // commits. Nothing was written.
        if (err instanceof ServiceRequiredError) {
            const ctxSvc = conversation.context;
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
            const question = detectedLang === "en"
                ? `Before I book${when ? ` ${when}` : ""}: which service is the appointment for, ${list}?`
                : `قبل ما أحجز${when ? ` ${when}` : ""}: الموعد لأي خدمة، ${list}؟`;
            conversation.msgs.push({ role: "assistant", content: question });
            persistConversation(msg.phone, activeClinic.id, conversation);
            logger.info({ phone: maskPhone(msg.phone), options: err.options.length }, "asked for the service before booking");
            return question;
        }
        if (err instanceof AppointmentConflictError) {
            {
                const held = conversation.context.proposedSlot;
                const lenReply = held && heldSlotLengthReply(activeClinic, held, conversation.context.doctorName ?? null, detectedLang);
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
            if (next.length === 0)
                return transientReply(detectedLang);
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
        const ctxSvc = conversation.context;
        if (ctxSvc.awaitingServiceForSlot && ctxSvc.proposedSlot) {
            const picked = resolveService(activeClinic, userText);
            if (picked) {
                const when = `${dateLabel(ctxSvc.proposedSlot.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(ctxSvc.proposedSlot.start_at, detectedLang)}`;
                ctxSvc.reason = picked;
                ctxSvc.awaitingServiceForSlot = false;
                if (!conversation.context.name) {
                    ctxSvc.awaitingNameForSlot = true;
                    conversation.setState("collecting_details");
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    const question = detectedLang === "en"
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
                    const want = ctxSvc.proposedSlot?.start_at;
                    return !!(held && want && held.start_at === want);
                })();
                try {
                    if (!alreadyMine)
                        await commitBooking(msg.phone, conversation.context, activeClinic);
                }
                catch (err) {
                    if (err?.name === "AppointmentConflictError" || err instanceof ServiceRequiredError) {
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
                conversation.context.offeredSlots = undefined;
                const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                persistConversation(msg.phone, activeClinic.id, conversation);
                adoptRecentMove(conversation.context, msg.phone, appt, () => persistConversation(msg.phone, activeClinic.id, conversation));
                const header = bookingDoneHeader(conversation.context, detectedLang);
                return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
            }
        }
    }
    // A promise only a human can keep is cut here, and the confirmation is completed from the
    // appointment row so a thin model answer can never leave out doctor, time or price.
    result = stripUnbackedPromise(result, detectedLang);
    // A reply may not claim the patient chose a time the record does not hold (2026-12-15).
    result = stripUnclaimedChoice(result, conversation.context.chosenSlot ?? null, askWhichTimeReply(activeClinic, conversation.context.proposedSlot ?? null, conversation.context.offeredSlots, conversation.context.doctorName ?? null, detectedLang));
    // A relative day word in the model's own sentence must match the slot it is about (2026-12-15, E).
    // Live: «موعد الساعة 10:00 صباحاً متاح اليوم بكل سرور» for a slot on 16 December, sent as-is.
    {
        const slotForDay = conversation.context.chosenSlot ?? conversation.context.proposedSlot ?? null;
        const slotDay = String(slotForDay?.start_at ?? "").slice(0, 10);
        if (slotDay && typeof result.reply === "string") {
            const fixed = fixRelativeDayWords(result.reply, slotDay, todayInZone(activeClinic.tz), detectedLang === "en" ? "en" : "ar", dateLabel(slotDay, detectedLang));
            if (fixed !== result.reply)
                result = { ...result, reply: fixed };
        }
    }
    // The name was captured this turn, or the patient gave it on an earlier turn: either way, asking
    // for it again reads as not listening. Live 2026-12-10: the patient said «اسمي أحمد» once and was
    // asked for the name three times, because this guard only ran on the turn that captured it.
    if (capturedNameThisTurn || conversation.context.name) {
        const withoutAsk = dropRepeatedNameRequest(result.reply, detectedLang);
        if (withoutAsk !== result.reply)
            result = { ...result, reply: withoutAsk };
    }
    // The name comes after a time exists (2026-12-15, live Arabic). Asking for it while a list is on
    // the table collected a name with nothing chosen, and the flow then asked which time, then asked
    // which time again: «من فضلك ما اسمك الكريم؟» → «أحمد حسن» → «تحب أنهي وقت؟» → «أيوه» → the same
    // question. Nothing is settled here, so the patient is asked for a time instead.
    if (!conversation.context.chosenSlot && !conversation.context.proposedSlot && result.action !== "escalate") {
        const asksName = /(?:اسمك|اسم حضرتك|الاسم الكريم|ما هو اسمك|قول اسمك|اكتب اسمك|your name|what is your name|may i have your name)/i.test(String(result.reply ?? ""));
        if (asksName) {
            const offeredTimes = conversation.context.offeredSlots?.times ?? [];
            result = {
                ...result,
                action: "reply",
                slot: null,
                reply: askWhichTimeReply(activeClinic, null, conversation.context.offeredSlots, conversation.context.doctorName ?? null, detectedLang, offeredTimes.length > 1),
            };
        }
    }
    // The model's own extraction counts as a name: a yes is only re-asked when no name is known at all.
    const modelSaidName = result.patient_name && isValidPatientName(result.patient_name) ? result.patient_name : null;
    // A yes to a time the model just proposed, with no name yet: ask for the name here, with the slot
    // held, instead of sending a thin «تمام» back (2026-12-11). The reply left the patient nothing to
    // answer, and the next bare yes was then written into the name field.
    // A yes with a slot and a name that wrote nothing (2026-12-11 round 23). Round 22 relayed the
    // model's «تمام» here — the name was known (the model returned it, and the flow had already copied
    // it into the context), no booking was written, and nothing was asked. Either write it or ask.
    if (result.action === "book-something" &&
        result.slot &&
        (isBareYes(userText) || isJustATime(userText)) &&
        !conversation.committedWrite) {
        const yesSlot = result.slot;
        const nameNow = conversation.context.name ?? modelSaidName;
        // A bare yes chooses nothing when the turn printed several times (2026-12-15, final acceptance):
        // the patient agreed, but not to one time. Ask which, and write nothing.
        {
            const timesInReply = (String(result.reply ?? "").match(/\d{1,2}[:.]\d{2}/g) ?? []).length;
            const offeredList = conversation.context.offeredSlots?.times ?? [];
            if (isBareYes(userText) && (timesInReply > 1 || offeredList.length > 1)) {
                const ask = askWhichTimeReply(activeClinic, yesSlot, conversation.context.offeredSlots, conversation.context.doctorName ?? null, detectedLang);
                conversation.context.proposedSlot = yesSlot;
                conversation.clearChoice();
                conversation.setState("choosing_slot");
                conversation.msgs.push({ role: "assistant", content: ask });
                persistConversation(msg.phone, activeClinic.id, conversation);
                logger.info({ phone: maskPhone(msg.phone), offered: Math.max(timesInReply, offeredList.length) }, "a bare yes over several times — asking which one");
                return ask;
            }
        }
        if (nameNow) {
            conversation.context.name = nameNow;
            conversation.context.proposedSlot = yesSlot;
            recordChoice(conversation.context, yesSlot, userText, choiceSourceKeeping(conversation.context, yesSlot, userText));
            try {
                await commitBooking(msg.phone, conversation.context, activeClinic);
                conversation.setState("done");
                conversation.context.offeredSlots = undefined;
                conversation.context.proposedSlot = undefined;
                const appt = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                persistConversation(msg.phone, activeClinic.id, conversation);
                adoptRecentMove(conversation.context, msg.phone, appt, () => persistConversation(msg.phone, activeClinic.id, conversation));
                const header = bookingDoneHeader(conversation.context, detectedLang);
                return appt ? ensureConfirmationDetails(header, appt, activeClinic, detectedLang) : header;
            }
            catch (err) {
                if (err instanceof ServiceRequiredError) {
                    const list = err.options
                        .map((o) => (detectedLang === "en" ? toEnglishService(o) : o))
                        .join(detectedLang === "en" ? " or " : " ولا ");
                    conversation.context.awaitingServiceForSlot = true;
                    conversation.setState("collecting_details");
                    persistConversation(msg.phone, activeClinic.id, conversation);
                    return detectedLang === "en"
                        ? `Which service is the appointment for, ${list}?`
                        : `الموعد لأي خدمة، ${list}؟`;
                }
                // The time went, or the write could not be made: say what happened instead of a 500. The
                // model's own reply is not relayed as a booking confirmation — nothing was written.
                if (err?.name !== "AppointmentConflictError") {
                    logger.warn({ phone: maskPhone(msg.phone), err: err?.message }, "yes-turn write failed; nothing written");
                }
                // The write keeps failing: the patient is handed to the staff rather than asked for a name
                // they have already given (2026-12-13 live: «I still need the name» four times, no booking).
                {
                    const ctxFail = conversation.context;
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
        const ctxModelYes = conversation.context;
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
        const when = `${dateLabel(yesSlot.start_at, detectedLang)} ${detectedLang === "en" ? "at" : "الساعة"} ${formatTime12h(yesSlot.start_at, detectedLang)}`;
        const question = detectedLang === "en"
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
        const asksForTime = /\d{1,2}[:.]\d{2}/.test(result.reply) ||
            // Only a time that is actually being held is a time this turn is about: a bare date in the
            // message ("عايز أحجز يوم 2026-12-17") must still get that day's openings (2026-12-13).
            (namesClockTime(userText) && !!conversation.context.proposedSlot);
        const dayNumber = namedDay ? String(Number(namedDay.date.slice(8, 10))) : null;
        const namesDay = !!dayNumber && (new RegExp(`(?:^|\\D)${dayNumber}(?:\\D|$)`).test(result.reply) ||
            result.reply.includes(namedDay.date) ||
            result.reply.includes(dateLabel(namedDay.date, detectedLang)));
        // The openings answer a question about the day or the time, and nothing else (2026-12-11 round
        // 22): they used to replace a service question — «تحب كشف ولا استشارة؟» — so the service was
        // never asked and the booking took the default one and its price.
        const replyAsksSomethingElse = /كشف|استشارة|خدمة|خدمات|سعر|كام|بكام|دكتور|طبيب|مع مين|تخصص|service|price|doctor|specialty/i.test(result.reply);
        const replyAsksAboutTime = /امتى|إمتى|وقت|ميعاد|موعد|\btime\b|\bwhen\b/i.test(result.reply);
        const replyIsAcknowledgment = isBareYes(result.reply) || /^\s*(?:تمام|طيب|ماشي|حاضر|ok|okay|sure|fine)[.!،\s]*$/i.test(result.reply);
        const mayOffer = (replyIsAcknowledgment || replyAsksAboutTime) && !replyAsksSomethingElse;
        // A patient who asked to book without naming a time is asked which time, or reminded of the time
        // already held, never shown a ladder of slots out of nowhere (2026-12-14, live on 011).
        // "Which day and time?" is only the right question when the patient named neither. A day that
        // is named must be answered about, not asked back (2026-12-14).
        const bookingWithoutTime = /(?:احجز|أحجز|حجز|book)/iu.test(userText) && !statedClockTime(userText) && !parseTargetDate(userText, tz);
        if (namedDay && mayOffer && bookingWithoutTime) {
            const heldNow = conversation.context.proposedSlot;
            result = {
                ...result,
                reply: heldNow
                    ? heldTimeAsk(heldNow.start_at, detectedLang, conversation.context)
                    : detectedLang === "en"
                        ? "Sure, which day and time suit you?"
                        : "تمام، تحب أنهي يوم والساعة؟",
            };
        }
        else if (namedDay && mayOffer && namedDay.date >= nowNaiveInZone(tz).slice(0, 10) && !asksForTime && !namesDay) {
            const openSlots = listAvailableSlots(namedDay.date, activeClinic, conversation.context.doctorName ?? null).slice(0, 3);
            const label = dateLabel(namedDay.date, detectedLang);
            const times = openSlots.map((s) => formatTime12h(s.start_at, detectedLang)).join(detectedLang === "en" ? ", " : "، ");
            if (openSlots.length > 0) {
                conversation.context.offeredSlots = {
                    day: namedDay.date,
                    times: openSlots.map((s) => s.start_at.slice(11, 16)),
                };
                result = {
                    ...result,
                    reply: detectedLang === "en"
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
                const byName = new Date(new Date(`${target.date}T00:00:00Z`).getTime() +
                    ((namedWeekdayIdx - isoDow + 7) % 7) * 86_400_000)
                    .toISOString()
                    .slice(0, 10);
                result = {
                    ...result,
                    action: "reply",
                    slot: null,
                    reply: detectedLang === "en"
                        ? `Just to be sure — do you mean ${byName} (the coming ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][namedWeekdayIdx]}) or ${target.date}?`
                        : `تقصد ${byName} (${["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"][namedWeekdayIdx]} الجاي) ولا ${target.date}؟`,
                };
                askedDateClarification = true;
            }
        }
        // A proposed booking on a closed day is always rejected. A closed day the patient merely
        // mentioned is answered truthfully only when the model did not already say it is closed —
        // and never at the cost of a booking the patient asked for on a different, open day.
        const proposedClosed = !askedDateClarification &&
            proposedDay &&
            closedDayReply(activeClinic, proposedDay, doctor, detectedLang)
            ? proposedDay
            : null;
        const targetClosed = !askedDateClarification &&
            target &&
            closedDayReply(activeClinic, target.date, doctor, detectedLang)
            ? target.date
            : null;
        const closedDay = proposedClosed ??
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
        const cleaned = conversation.lastRefusalReply ? null : sanitizeOfferedTimes(result.reply, activeClinic, conversation.context.doctorName ?? null, userText, detectedLang, new Date(engineNowMs()), conversation.msgs
            .filter((m) => m.role === "user")
            .slice(0, -1)
            .slice(-2)
            .map((m) => m.content)
            .join(" "), (info) => {
            recordedOfferThisTurn = true;
            // The list the patient is choosing from, as it stands after this turn: the same times across
            // the turns of one choice (2026-12-15).
            choiceTrace("offer-list", {
                where: "sanitize",
                day: info.day,
                times: info.times,
                previous: conversation.context.offeredSlots?.times ?? null,
            });
            conversation.context.offeredSlots = info;
            // The bot just printed times for another day: it is no longer asking about the slot it was
            // confirming, so a yes now means the list it printed (2026-12-11). Without this the
            // confirmation stayed on the table and the patient's yes booked the day they had rejected.
            const proposed = conversation.context.proposedSlot;
            if (proposed?.start_at && String(proposed.start_at).slice(0, 10) !== info.day) {
                conversation.context.proposedSlot = undefined;
            }
        }, conversation.context.offeredSlots?.day ?? null, conversation.context.offeredSlots?.times ?? null);
        if (cleaned)
            result = { ...result, reply: cleaned };
        const honest = stripFalseCompletionClaim(result.reply ?? "");
        if (honest)
            result = { ...result, reply: honest };
        // The record must match the screen (2026-12-15, c7 live). When the model books one of three
        // offered times and the reply names only that one, the stored offer list has to become that one
        // time: a bare yes resolves against what is stored, so a store of three behind a screen of one
        // sent the next turn back to "which time?" and looped. This is the choke point for every writer.
        const addressed = ensureAddressOnLocationQuestion(result.reply ?? "", userText, detectedLang === "en" ? activeClinic.address_en || activeClinic.address : activeClinic.address, detectedLang === "en" ? "en" : "ar");
        if (addressed)
            result = { ...result, reply: addressed };
    }
    // Two behaviours a prompt alone cannot hold: a vague "any time" must become a concrete
    // offer, and "why is it not available?" may only be answered with what the data holds.
    if (result.action === "reply") {
        const upcoming = listMultiDayAvailableSlots(todayInZone(activeClinic.tz), 2, activeClinic, conversation?.context.doctorName ?? null).flatMap((d) => d.slots);
        result = answerOffTopic(result, userText, detectedLang);
        // The same complaint a second time gets the clinic's number, not another apology.
        const userTurns = conversation.msgs.filter((m) => m.role === "user");
        const previousUserText = userTurns.length >= 2 ? userTurns[userTurns.length - 2].content : "";
        result = escalateRepeatedComplaint(result, userText, previousUserText, activeClinic.phone ?? "", detectedLang);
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
            }
            catch (err) {
                logger.warn({ err }, "complaint: could not queue the handoff");
            }
        }
        const lastBotText = [...conversation.msgs].reverse().find((m) => m.role === "assistant")?.content ?? "";
        if (upcoming.length > 0 && !result.slot) {
            result = resolveBareYes(result, userText, lastBotText, activeClinic.doctors?.[0]?.name ?? null, upcoming[0], formatTime12h(upcoming[0].start_at, detectedLang), detectedLang);
        }
        if (isVagueAgreement(userText) && !result.slot && upcoming.length > 0) {
            const first = upcoming[0];
            result = proposeFirstSlot(result, first, formatTime12h(first.start_at, detectedLang), activeClinic.doctors?.[0]?.name ?? null, detectedLang);
            // What the patient was SHOWN and what a bare yes resolves against must be the same set
            // (2026-12-15, c7). This guard narrows the reply to one time; the stored offer list used to
            // stay at three, so the next «أيوه» resolved against three times the patient had never been
            // shown and booked the first of them. The shown set and the stored set are now the same time.
            const shownDay = first.start_at.slice(0, 10);
            conversation.context.offeredSlots = { day: shownDay, times: [first.start_at.slice(11, 16)] };
            conversation.context.proposedSlot = { start_at: first.start_at, end_at: first.end_at };
            persistConversation(msg.phone, activeClinic.id, conversation);
        }
        else {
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
        const ctxMoved = conversation.context;
        const fromIso = ctxMoved.movedFrom
            ?? (heldAtTurnStart && nowHeld && nowHeld.start_at !== heldAtTurnStart ? heldAtTurnStart : undefined);
        if (fromIso) {
            const toIso = ctxMoved.movedTo ?? nowHeld?.start_at ?? fromIso;
            ctxMoved.movedFrom = fromIso;
            ctxMoved.movedTo = toIso;
            persistConversation(msg.phone, activeClinic.id, conversation);
            if (!/تغيير|نقل|moved/i.test(result.reply ?? "")) {
                const header = bookingDoneHeader({ movedFrom: fromIso, movedTo: toIso }, detectedLang);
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
        }
        else if (wanted) {
            // The model said "booked" but the engine did not write it. If the slot is still free the
            // booking simply did not run (e.g. the patient answered "yes" without picking a time),
            // so ask for the explicit confirmation instead of telling them the time is gone.
            // The slot has to be checked as a whole slot: a bare start time never matches the template, so
            // this used to read as "the time is gone" for a time that was free (2026-12-13 live).
            const wantedFull = slotAt(String(wanted).slice(0, 10), String(wanted).slice(11, 16), activeClinic);
            if (revalidateSlot(wantedFull, activeClinic, conversation.context.doctorName ?? null)) {
                conversation.context.proposedSlot = wantedFull;
                setSession(activeClinic.id, msg.phone, conversation);
                // The hold has to be in the database, not only in the process: the next turn may be served
                // by another worker, and a hold the name cannot find is a question with no answer behind it
                // (2026-12-15 — the English name turn found nothing held and booked nothing).
                persistConversation(msg.phone, activeClinic.id, conversation);
                logger.info({ phone: maskPhone(msg.phone), wanted }, "model claimed a booking the engine did not write; slot still free");
                // The model told the patient they are booked and the time really is free, so the engine writes
                // the appointment instead of contradicting the sentence it just sent (2026-12-13).
                if (conversation.context.name) {
                    const chosenNow = conversation.context.chosenSlot;
                    // Only a time the patient chose is made true here (2026-12-15): the model's claim is not
                    // a choice, and writing it is how a time nobody picked became a booking.
                    if (chosenNow && chosenNow.start_at === wantedFull.start_at) {
                        try {
                            await commitBooking(msg.phone, conversation.context, activeClinic);
                            conversation.setState("done");
                            conversation.context.proposedSlot = undefined;
                            conversation.context.offeredSlots = undefined;
                            persistConversation(msg.phone, activeClinic.id, conversation);
                            const wrote = getActiveAppointmentByPhone(msg.phone, activeClinic.id);
                            if (wrote) {
                                result.reply = ensureConfirmationDetails(bookingDoneHeader(conversation.context, detectedLang), wrote, activeClinic, detectedLang);
                                return result.reply;
                            }
                        }
                        catch (err) {
                            logger.warn({ phone: maskPhone(msg.phone), err: err?.message }, "a claimed booking could not be written");
                        }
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
            if (nextSlots.length === 0)
                return transientReply(detectedLang);
            result.reply =
                detectedLang === "en"
                    ? `Sorry, that booking didn't go through just now, so nothing was booked. The nearest open times are: ${next}. Which one suits you?`
                    : `معلش، الحجز ما تمّش دلوقتي، فمفيش حجز اتسجل. أقرب مواعيد فاضية: ${next}. تحب أنهي واحد؟`;
            return result.reply;
        }
        else {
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
        }
        catch { }
    }
    // A held time is the patient's choice (2026-12-15): a later booking request that names no time keeps
    // it, and the model's ladder of other openings does not replace it. This runs before the handoff
    // bookkeeping so neither branch can lose the slot.
    if (isBookingRequestText(userText) && !statedClockTime(userText)) {
        // The hold may live in the session or in the persisted row (they are not always the same object).
        const heldNow = conversation.context.proposedSlot ??
            getConversationStateAnyForm(msg.phone, activeClinic.id)?.context
                ?.proposedSlot;
        if (heldNow) {
            result.reply = heldTimeAsk(heldNow.start_at, detectedLang, conversation.context);
        }
    }
    // A turn that told the patient a person will reply is a handoff: it is remembered in the same
    // context that gets persisted, so the next bare name does not book behind that promise
    // (2026-12-13, verifier: five "yes" gave the handoff line, then «محمود» wrote 15:30).
    if (typeof result.reply === "string" && HANDOFF_PROMISE.test(result.reply)) {
        // A request to book is a booking, in whatever words it arrives (2026-12-14, parent). A promise
        // that a person will reply is never the answer to one: the engine answers the booking itself and
        // the chat is not handed off, so the patient's next «؟» or «.» is still a live conversation.
        const ctxBooking = conversation.context;
        // A chat that is mid-booking is a booking context even when this particular message is a «؟» or
        // a «.»: the patient is in the middle of booking, so a promise that a human will reply is not the
        // answer (2026-12-15, live model: a booking conversation drifted into the handoff twice in a row).
        // The session and the persisted row are not always the same object: read both.
        const persistedBooking = (getConversationStateAnyForm(msg.phone, activeClinic.id)?.context ?? {});
        const midBooking = [ctxBooking, persistedBooking].some((c) => Boolean(c.proposedSlot || c.offeredSlots || c.awaitingNameForSlot || c.awaitingServiceForSlot));
        if (isBookingRequestText(userText)) {
            // Remember that this chat is a booking chat (2026-12-15): a booking request with no time holds
            // no slot, so the flags above are empty, and the next «؟» must still not be answered with a
            // promise that a human will reply.
            conversation.context.bookingIntent = true;
        }
        const bookingChat = Boolean(conversation.context.bookingIntent);
        if (isBookingRequestText(userText) || midBooking || bookingChat) {
            // The chat is live again: nothing about a request to book is inert (2026-12-14).
            conversation.context.handedOff = false;
            conversation.context.nameLoopHandedOff = false;
            // Keep whatever time the patient already put on the table: a booking request that names no
            // time is not a reason to forget the 6 PM he asked for two messages ago.
            const heldNow = conversation.context.proposedSlot;
            result.reply =
                holdStatedTimeForBooking(msg, userText, detectedLang) ??
                    (heldNow
                        ? heldTimeAsk(heldNow.start_at, detectedLang, conversation.context)
                        : detectedLang === "en"
                            ? "Sure — which day and time suit you?"
                            : "تمام، تحب أنهي يوم والساعة؟");
        }
        else {
            // A promise a person will reply releases the hold — but only when the patient actually said
            // something. A «؟» or a «.» draws the same model line, and it must not throw away the time he
            // already asked for (2026-12-14).
            const substance = String(userText ?? "").replace(/[.؟?!،,\s\u061F]/g, "");
            if (substance.length > 0) {
                clearHoldForHandoff(conversation.context);
                if (conversation.state === "collecting_details")
                    conversation.setState("welcome");
            }
            else {
                conversation.context.handedOff = true;
            }
        }
    }
    // The same line twice in a row is a bug a patient can see (2026-12-14 live on 011: the handoff
    // line went out twice, verbatim, with nothing between). If this turn's reply repeats the last
    // thing the patient saw, say something that moves the conversation instead.
    {
        const previous = lastAssistantAtTurnStart;
        if (typeof result.reply === "string" && previous && result.reply.trim() === String(previous).trim()) {
            // Keep what the turn actually says — the offered times, the question — and make it new.
            // Replacing the line wholesale threw away the substance (2026-12-14: a bare name got
            // "I'm still here…" instead of the openings on the table).
            result.reply = detectedLang === "en" ? `To be clear: ${result.reply}` : `معلش، أوضح تاني: ${result.reply}`;
        }
        if (typeof result.reply === "string") {
            conversation.context.lastSentReply = result.reply;
        }
    }
    // A restart must not make the patient answer twice, or lose the slot on the table (2026-12-11).
    persistConversation(msg.phone, activeClinic.id, conversation);
    // Identifiers and shapes, never the patient's words or number (review L2).
    logger.info({
        phone: maskPhone(msg.phone),
        clinic_id: activeClinic.id,
        state: conversation.state,
        action: result.action,
        confidence: result.confidence,
        slot: result.slot,
        replyLength: result.reply?.length ?? 0,
    }, "turn");
    // If the last thing the patient saw was our own glitch line, an escalate now is the model
    // reacting to that failure, not a patient asking for a human. Treat it as transient: answer,
    // queue the handoff for the portal, and keep the chat with the bot (live 2026-12-10, 02:00).
    // The flag lives in the session context because the glitch line is returned before the reply is
    // appended to the transcript, so the transcript cannot be asked what the patient last saw.
    const escalateAfterGlitch = result.action === "escalate" && conversation.context.lastWasGlitch === true;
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
        // The whole context is kept, and the state with it (2026-12-15, c5). This used to write a
        // reduced context (name, doctor, history) under state "welcome", which threw away the held time,
        // the offer list, the refused times and the glitch flag. The next message was then parsed from
        // nothing: a bare «11» became a handoff, and because the flag was lost the escalate stuck and the
        // booking vanished. A failed turn must leave the conversation exactly where it was.
        conversation.context.lastWasGlitch = true;
        // The in-memory context is what the next turn reads first, and the flow machine has just set
        // handedOff on it. Clearing only the stored copy left the chat inert: the next message took the
        // "promised a person" gate and answered the same handoff (c5).
        conversation.context.handedOff = false;
        setSession(activeClinic.id, msg.phone, conversation);
        upsertConversationState(msg.phone, {
            // The flow machine raises its own escalate while the model is failing, so the state it hands
            // back here is often "escalate". Preserving that parks the chat with staff for good (c5);
            // forcing "welcome" restarts it and loses the booking. Keep the conversation where it was:
            // mid-booking if a time is on the table, otherwise the greeting.
            state: (conversation.state === "escalate"
                ? conversation.context.proposedSlot || conversation.context.offeredSlots
                    ? "choosing_slot"
                    : "welcome"
                : conversation.state),
            context: {
                ...conversation.context,
                humanTakeover: false,
                handedOff: false,
                history: conversation.msgs ? conversation.msgs.map((m) => ({ role: m.role, content: m.content })) : [],
            },
        }, activeClinic.id);
        // The line promises a person, and the wrapper records this message as skipped for staff
        // (recordSilentMessage, silentReason "skipped"), so one failure leaves one honest handoff and one
        // queue entry. No retry loop, no duplicate row (2026-12-12).
        // A provider glitch is not a handoff (2026-12-15, parent): the chat stays with the bot, so telling
        // the patient a human was told is a promise the system has just decided not to keep. Say the
        // honest thing and let the next turn try again. Staff still see the skipped message in the portal.
        result.reply =
            detectedLang === "en"
                ? "Something went wrong on my side just now — give me a moment and try again."
                : "حدث خطأ مؤقت عندي، حاول تاني بعد شوية.";
        setSession(activeClinic.id, msg.phone, conversation);
        return result.reply;
    }
    // Anything that gets past the transient branch is a real turn: the glitch line is no longer the
    // last thing the patient saw.
    conversation.context.lastWasGlitch = false;
    if (result.action === "escalate" || conversation.state === "escalate") {
        // 1. Activate human takeover immediately in session and DB
        conversation.setHumanTakeover(true);
        setHumanTakeover(msg.phone, true, activeClinic.id);
        upsertConversationState(msg.phone, {
            state: "escalate",
            context: {
                ...conversation.context,
                name: conversation.context.name,
                doctorName: conversation.context.doctorName,
                escalateReason: result.reason || msg.msgText || "طلب موظف بشري",
                escalatedAt: new Date().toISOString(),
            },
        }, activeClinic.id);
        writeAudit({
            phone: msg.phone,
            action: "escalate",
            event_source: "whatsapp",
            // Review H3: the audit log records that an escalation happened, not what the patient wrote.
            detail: { reason: result.reason ? result.reason.slice(0, 200) : null },
        });
        try {
            const cleanClinicPhone = activeClinic.phone ? activeClinic.phone.replace(/\D/g, "") : "";
            if (cleanClinicPhone.length >= 10 &&
                cleanClinicPhone !== "201000000000" &&
                cleanClinicPhone !== "201001234567") {
                const notifText = `🚨 *تنبيه عاجل بالعيادة — طلب تدخل بشري!*\n\n• *المريض:* ${conversation.context.name || "مريض"}\n• *الهاتف:* ${msg.phone}\n• *السبب:* ${result.reason || msg.msgText || "طلب التحدث لموظف"}\n• *الحالة:* المحادثة محولة للإشراف البشري`;
                gwFetch("/internal/send", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ clinicId: activeClinic.id, path: "takeover_alert", phone: cleanClinicPhone, message: notifText }),
                }).catch(() => { });
            }
        }
        catch (err) {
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
                recent: (conversation.msgs ?? []).slice(-6).map((m) => ({ role: m.role, content: m.content })),
            },
            lang: detectedLang,
        });
    }
    // A time the engine knows is taken is said out loud (2026-12-11), whatever the model chose to
    // write. Same place and shape as the name guard: deterministic, not another instruction.
    {
        const fact = conversation.context.namedTimeFact;
        if (fact && fact.free === false && fact.taken === true && fact.label && typeof result.reply === "string") {
            result.reply = ensureTakenClause(result.reply, fact.label, detectedLang);
        }
        if (fact)
            conversation.context.namedTimeFact = undefined;
    }
    // The clinic is never described as having nobody who can help (2026-12-15, final acceptance).
    if (typeof result.reply === "string" && result.reply) {
        result.reply = replaceNoSpecialistClaim(result.reply, activeClinic.doctors ?? [], detectedLang);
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
        result.reply = stripClaimedHistory(result.reply, (conversation.msgs ?? []).map((m) => ({ role: m.role, content: m.content })));
    }
    // No booking question bolted onto a factual answer (2026-12-11, his note).
    if (typeof result.reply === "string" && result.reply) {
        result.reply = stripTrailingBookingAsk(result.reply, msg.msgText ?? "", result.action, (conversation.msgs ?? []).map((m) => ({ role: m.role, content: m.content })), 
        // Only the flow's own state keeps a booking question alive; a booking word anywhere in the
        // thread used to be enough, which kept the salesy greeting on a bare «Hi» (2026-12-12).
        recordedOfferThisTurn || ["choosing_slot", "collecting_details", "confirming"].includes(String(conversation.state)));
    }
    // A stray doctor name with a question mark is not a question (2026-12-11 adversarial pass).
    if (typeof result.reply === "string" && result.reply) {
        result.reply = stripDanglingName(result.reply, (activeClinic.doctors ?? []).map((d) => d.name));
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
            recent: (conversation.msgs ?? []).map((m) => ({ role: m.role, content: m.content })),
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
/**
 * The last word on a name question (2026-12-25, parent): a name may only be asked for when a hold
 * carries a day and a time. Whatever produced the text, a name question without a hold is replaced by
 * an answer and a booking offer, in the conversation's language. Exported so the gate can be tested
 * on its own, and used at the one place every reply passes through.
 */
export function gateNameQuestion(reply, hasHoldWithSlot, patientText) {
    if (typeof reply !== "string" || !reply.trim())
        return reply;
    const nameQuestion = /(?:اسم\s+حضرتك|اسمك|الاسم\s+الكامل|الاسم\s+بالكامل|باسم\s+مين|على\s+اسم\s+مين|أحطه\s+باسم|أحطها\s+باسم|اكتب\s+اسم|قولّي\s+اسم|your\s+(?:full\s+)?name|what\s+name|whose\s+name|the\s+name\s+to\s+put|name\s+to\s+(?:put|book)|name\s+for\s+the\s+booking)/iu;
    if (!nameQuestion.test(reply) || hasHoldWithSlot)
        return reply;
    const lang = /[\u0600-\u06FF]/.test(String(patientText ?? "")) ? "ar" : "en";
    const kept = reply
        .split(/(?<=[.!؟?])\s+/u)
        .filter((sentence) => !nameQuestion.test(sentence))
        .join(" ")
        .trim();
    const offer = lang === "ar" ? "تحب أحجزلك أقرب ميعاد؟" : "Would you like me to book you the nearest appointment?";
    if (kept)
        return `${kept} ${offer}`;
    return lang === "ar"
        ? "الدكتور هو اللي يشوف الحالة الأول. تحب أحجزلك أقرب ميعاد؟"
        : "The doctor needs to see you first. Would you like me to book you the nearest appointment?";
}
function maskPhone(phone) {
    const digits = String(phone ?? "").replace(/\D/g, "");
    return digits.length >= 4 ? `***${digits.slice(-4)}` : "***";
}
/**
 * Session cookie (review H1/H3, 2026-12-09): unreadable from JavaScript, HTTPS-only when the
 * request arrived over HTTPS. The portal no longer keeps a copy in localStorage, so a script that
 * runs in the page cannot lift the session.
 */
function setPortalCookie(req, res, token) {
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
function applySecurityHeaders(_req, res, next) {
    res.setHeader("Content-Security-Policy", "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline'; " +
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src 'self' data: https://fonts.gstatic.com; " +
        "img-src 'self' data:; " +
        "connect-src 'self'; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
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
function nameReask(lang, attempt) {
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
export function createApp({ inboundUploadDeadlineMs } = {}) {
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
                if (err) {
                    next(err);
                    return;
                }
                eventJson(req, res, (parseError) => {
                    inboundLimits.finishUpload(req);
                    if (!res.headersSent && !res.destroyed)
                        next(parseError);
                });
            });
        }
        else {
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
    const asyncRoute = (handler) => (req, res, next) => {
        try {
            const result = handler(req, res, next);
            if (result && typeof result.then === "function") {
                result.catch(next);
            }
        }
        catch (err) {
            next(err);
        }
    };
    for (const method of ["get", "post", "put", "patch", "delete"]) {
        const register = app[method].bind(app);
        app[method] = (path, ...handlers) => register(path, ...handlers.map((h) => typeof h === "function" && h.length < 4 ? asyncRoute(h) : h));
    }
    /**
     * Role gate (review M4): settings, knowledge base, outbound sends and the WhatsApp pairing QR are
     * owner work. Reception keeps bookings, attendance and the inbox.
     */
    const ownerOnly = (req, res) => {
        const role = req.portalUser?.role;
        if (role === "owner" || role === "platform_admin")
            return true;
        res.status(403).json({ error: "هذه العملية متاحة لمالك العيادة فقط" });
        return false;
    };
    /** Fixed-window limit for QR fetches (review H2): the pairing payload is worth brute-forcing. */
    const qrHits = new Map();
    const qrRateLimited = (req) => {
        // Keyed on the session only (review N2): behind a proxy, req.ip can be spoofed with a crafted
        // X-Forwarded-For, and the route is owner-gated anyway, so an IP key adds nothing but a bypass.
        const key = `u:${req.portalUser?.userId ?? "anonymous"}`;
        const now = Date.now();
        const hits = (qrHits.get(key) || []).filter((t) => now - t < 60_000);
        hits.push(now);
        if (qrHits.size > 5000)
            qrHits.clear();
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
        if (req.body?.confirm !== true) {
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
        }
        catch (err) {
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
            .prepare(`SELECT cs.customer_id, cs.state, cs.human_takeover, cs.last_interaction_at,
                c.name
         FROM conversation_state cs
         LEFT JOIN customer c ON c.phone = cs.customer_id AND c.clinic_id = ?
         WHERE cs.clinic_id = ?
         ORDER BY cs.last_interaction_at DESC
         LIMIT 50`)
            .all(clinic.id, clinic.id);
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
        const persisted = getConversationState(phone, clinicId) ||
            getConversationState(phone.replace(/@.*$/, ""), clinicId);
        let msgs = session && session.msgs ? session.msgs.filter((m) => m.content && m.content.trim().length > 0) : [];
        if (msgs.length === 0 && persisted && persisted.context?.history) {
            msgs = persisted.context.history;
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
        const { enable } = req.body;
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
        }
        else {
            const session = getSession(clinic.id, phone);
            if (session)
                session.setHumanTakeover(true);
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
    const csvCell = (value) => {
        let text = String(value ?? "");
        if (/^[=+\-@\t\r]/.test(text))
            text = `'${text}`;
        return `"${text.replace(/"/g, '""')}"`;
    };
    const handleExportCsv = (req, res) => {
        const clinic = getClinicById(clinicScope(req));
        if (!clinic) {
            res.status(404).send("Clinic not found");
            return;
        }
        const appointments = getDbInstance()
            .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC")
            .all(clinic.id);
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
        const rows = appointments.map((a) => [
            csvCell(a.id),
            csvCell(a.name || "مريض"),
            csvCell(a.phone),
            csvCell(a.doctor_name || clinic.doctors?.[0]?.name || "الطبيب المعالج"),
            csvCell(formatTime12h(a.start_at)),
            csvCell(a.status === "confirmed" ? "مؤكد" : "ملغي"),
            csvCell(a.created_at || ""),
        ].join(","));
        const csvContent = BOM + [header, ...rows].join("\r\n");
        const filename = `appointments-${new Date().toISOString().slice(0, 10)}.csv`;
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(csvContent);
    };
    app.get("/api/appointments/export.csv", handleExportCsv);
    app.get("/api/portal/appointments/export.csv", handleExportCsv);
    /** Get Clinic Settings */
    const handleGetSettings = (req, res) => {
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
    function normalizeWorkingHours(input) {
        if (!input || typeof input !== "object")
            return {};
        const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
        const out = {};
        for (const day of days) {
            const raw = input[day];
            if (!Array.isArray(raw) || raw.length === 0) {
                out[day] = [];
                continue;
            }
            out[day] = raw.map((item) => {
                if (Array.isArray(item) && item.length >= 2) {
                    return [String(item[0]), String(item[1])];
                }
                if (item && typeof item === "object" && item.start && item.end) {
                    return [String(item.start), String(item.end)];
                }
                return ["09:00", "22:00"];
            });
        }
        return out;
    }
    /** Update Clinic Settings (Doctors, Services, Price List, Working Hours, Slot Minutes) */
    const handleUpdateSettings = (req, res) => {
        const clinicId = clinicScope(req);
        const clinic = getClinicById(clinicId);
        if (!clinic) {
            res.status(404).json({ error: "clinic not found" });
            return;
        }
        const { doctors, services, price_list, working_hours, slot_minutes, address, phone, name, holidays, breaks, min_lead_minutes, booking_horizon_days, queue_mode, tz, reminder_leads, } = req.body;
        const normWorkingHours = working_hours !== undefined ? normalizeWorkingHours(working_hours) : clinic.working_hours;
        // Hours that end at or before they start (22:00→02:00) produce no slots at all, and the bot
        // would then tell every patient the clinic is fully booked. Reject the save with a reason.
        const DAY_LABELS = {
            sun: { ar: "الأحد", en: "Sunday" },
            mon: { ar: "الاثنين", en: "Monday" },
            tue: { ar: "الثلاثاء", en: "Tuesday" },
            wed: { ar: "الأربعاء", en: "Wednesday" },
            thu: { ar: "الخميس", en: "Thursday" },
            fri: { ar: "الجمعة", en: "Friday" },
            sat: { ar: "السبت", en: "Saturday" },
        };
        const badHoursDay = Object.entries(normWorkingHours).find(([, ranges]) => (ranges ?? []).some(([open, close]) => !/^\d{2}:\d{2}$/.test(open) || !/^\d{2}:\d{2}$/.test(close) || close <= open));
        if (badHoursDay) {
            const label = DAY_LABELS[badHoursDay[0]] ?? { ar: badHoursDay[0], en: badHoursDay[0] };
            res.status(400).json({
                error: `ساعات العمل مش صح يوم ${label.ar}: وقت الإغلاق لازم يكون بعد وقت الفتح (مثال 09:00 إلى 17:00). لو العيادة بتقفل بعد نص الليل، قسّم المواعيد على يومين. / Working hours are invalid on ${label.en}: the closing time must be after the opening time (e.g. 09:00 to 17:00). For hours that pass midnight, split them across two days.`,
            });
            return;
        }
        const normSlotMinutes = slot_minutes !== undefined ? Number(slot_minutes) || 20 : clinic.slot_minutes;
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
            // Queue mode is the clinic's own choice (2026-12-21): 1 = turns, 0 = appointments.
            ...(queue_mode !== undefined ? { queue_mode: queue_mode === true || queue_mode === "1" || queue_mode === 1 ? 1 : 0 } : {}),
        });
        if (working_hours) {
            try {
                const dayNames = {
                    sat: "السبت",
                    sun: "الأحد",
                    mon: "الاثنين",
                    tue: "الثلاثاء",
                    wed: "الأربعاء",
                    thu: "الخميس",
                    fri: "الجمعة",
                };
                const workingDays = [];
                const offDays = [];
                let commonTime = "";
                for (const [k, name] of Object.entries(dayNames)) {
                    const intervals = normWorkingHours[k] || [];
                    if (intervals.length === 0) {
                        offDays.push(name);
                    }
                    else {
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
                    }
                    else if (offDays.length === 1) {
                        summary = `العيادة تعمل طوال أيام الأسبوع ما عدا ${offDays[0]} ${commonTime || ""}. (${offDays[0]} إجازة أسبوعية).`;
                    }
                    else if (workingDays.length <= 3) {
                        summary = `العيادة تعمل أيام (${workingDays.join("، ")}) ${commonTime || ""}. باقي الأيام إجازة.`;
                    }
                    else {
                        summary = `العيادة تعمل طوال أيام الأسبوع ما عدا (${offDays.join("، ")}) ${commonTime || ""}. (${offDays.join("، ")} إجازة أسبوعية).`;
                    }
                }
                else {
                    summary = "العيادة في إجازة حالياً.";
                }
                const existingFaq = listKnowledgeBase(clinic.id).find((item) => item.question_key.includes("مواعيد") || item.question_key.includes("ساعات العمل"));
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
            }
            catch (e) {
                logger.warn({ error: e }, "Failed to auto-sync working hours to knowledge base");
            }
        }
        if (address) {
            try {
                const existingAddr = listKnowledgeBase(clinic.id).find((item) => item.question_key.includes("عنوان") || item.question_key.includes("مكان"));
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
            }
            catch (e) {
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
                    label: String(p.service ?? p.name ?? "").trim(),
                    price: Number(p.price),
                    currency: p.currency ?? "EGP",
                }))
                    .filter((p) => p.label && Number.isFinite(p.price) && p.price > 0);
                const existingPrice = listKnowledgeBase(clinic.id).find((item) => item.question_key.includes("سعر") || item.question_key.includes("اسعار"));
                const currencyWord = (code) => code === "EGP" ? "جنيه" : code === "USD" ? "دولار" : code === "SAR" ? "ريال" : code;
                const answer = priced.length > 0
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
            }
            catch (e) {
                logger.warn({ error: e }, "Failed to auto-sync price to knowledge base");
            }
        }
        if (slot_minutes !== undefined) {
            try {
                const existingDuration = listKnowledgeBase(clinic.id).find((item) => item.question_key.includes("مدة") || item.question_key.includes("وقت الكشف"));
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
            }
            catch (e) {
                logger.warn({ error: e }, "Failed to auto-sync duration to knowledge base");
            }
        }
        res.json({ ok: true, clinic: updated ?? clinic });
    };
    const ownerSettings = (req, res) => {
        if (!ownerOnly(req, res))
            return;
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
            .all(clinic.id);
        const resolvePortalLang = (r, s) => {
            const queryLang = r.query?.lang === "en" || r.query?.lang === "ar" ? r.query.lang : undefined;
            const cookieHdr = r.headers?.cookie || "";
            const m = cookieHdr.match(/portal_lang=(ar|en)/);
            const cookieLang = m?.[1];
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
                error: "إنشاء العيادات متاح للمشغل فقط (operator credential required). Set ALLOW_SELF_SERVE_SIGNUP=true to allow self-serve signup.",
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
        }
        catch (err) {
            res.status(500).json({ error: err?.message || "فشل في تسجيل العيادة" });
        }
    });
    /** Send direct WhatsApp message from receptionist */
    app.post("/api/conversations/:phone/send", async (req, res) => {
        if (!ownerOnly(req, res))
            return;
        const { phone } = req.params;
        const { message } = req.body;
        if (!message || !message.trim())
            return res.status(400).json({ error: "الرسالة فارغة" });
        try {
            const clinicId = clinicScope(req);
            if (!clinicId)
                return res.status(403).json({ error: "clinic required" });
            const delivery = await gwFetch("/internal/send", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ clinicId, path: "staff", phone, message }),
            });
            if (!delivery.ok)
                return res.status(delivery.status === 403 ? 403 : 502)
                    .json({ error: delivery.status === 403 ? "outbound_window_closed" : "send_failed" });
            setHumanTakeover(phone, true, clinicScope(req));
            const session = getSession(clinicScope(req), phone);
            if (session) {
                session.setHumanTakeover(true);
                session.msgs.push({ role: "assistant", content: message });
            }
            res.json({ ok: true, phone, message });
        }
        catch {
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
            .prepare(`SELECT id, name, phone, doctor_name, start_at, end_at, status, source, attendance_status, created_at
         FROM appointment WHERE clinic_id = ? AND phone IN (${placeholders})
         ORDER BY start_at DESC LIMIT 100`)
            .all(clinicId, ...ids);
        const history = state?.context?.history ?? [];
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
        if (!clinic)
            return res.status(404).json({ error: "clinic not found" });
        const appt = getDbInstance()
            .prepare("SELECT * FROM appointment WHERE id = ? AND clinic_id = ?")
            .get(String(req.params.id), clinicId);
        if (!appt)
            return res.status(404).json({ error: "الموعد غير موجود" });
        const day = String(req.query.date ?? "").trim() || todayInZone(clinic.tz);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
            return res.status(400).json({ error: "تاريخ غير صحيح" });
        const slots = listAvailableSlots(day, clinic, appt.doctor_name ?? null);
        res.json({ date: day, slots });
    });
    /** Move a booking from the dashboard, under the same rules the bot follows. */
    app.post("/api/portal/appointments/:id/reschedule", (req, res) => {
        const clinicId = clinicScope(req);
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return res.status(404).json({ error: "clinic not found" });
        const id = String(req.params.id);
        const rawStart = String(req.body?.start_at ?? "").trim();
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(rawStart)) {
            return res.status(400).json({ error: "وقت غير صحيح" });
        }
        // Slots in the clinic grid carry seconds ("09:20:00"); a plain "09:20" is the same slot.
        const startAt = rawStart.length === 16 ? `${rawStart}:00` : rawStart;
        const existing = getDbInstance()
            .prepare("SELECT * FROM appointment WHERE id = ? AND clinic_id = ?")
            .get(id, clinicId);
        if (!existing)
            return res.status(404).json({ error: "الموعد غير موجود" });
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
        }
        catch (err) {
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
        if (q.length < 2)
            return res.json({ query: q, patients: [], appointments: [] });
        const like = `%${q}%`;
        const db = getDbInstance();
        const patients = db
            .prepare(`SELECT phone, name, language FROM customer
         WHERE clinic_id = ? AND (name LIKE ? OR phone LIKE ?) ORDER BY name LIMIT 15`)
            .all(clinicId, like, like);
        const appointments = db
            .prepare(`SELECT id, name, phone, doctor_name, start_at, status FROM appointment
         WHERE clinic_id = ? AND (name LIKE ? OR phone LIKE ?)
         ORDER BY start_at DESC LIMIT 15`)
            .all(clinicId, like, like);
        res.json({ query: q, patients, appointments });
    });
    /** Notifications: bookings, and any patient message the bot did not answer. */
    app.get("/api/portal/notifications", (req, res) => {
        const clinicId = clinicScope(req);
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const msgs = messageStats(clinicId, since);
        const skipped24h = getDbInstance()
            .prepare(`SELECT COUNT(*) AS n FROM notification
         WHERE clinic_id = ? AND kind = 'skipped' AND created_at >= ?`)
            .get(clinicId, since);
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
            ? raw.map((v) => Number(v)).filter((v) => Number.isFinite(v))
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
            .prepare(`SELECT phone, kind, message, created_at FROM notification
         WHERE clinic_id = ? AND seen_at IS NULL AND kind IN ('takeover', 'skipped', 'price_question')
         ORDER BY created_at DESC LIMIT 200`)
            .all(clinicId);
        const byPhone = new Map();
        for (const r of rows) {
            if (!r.phone)
                continue;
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
            const history = (state?.context
                ?.history ?? []);
            const lastPatient = item.message ||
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
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const db = getDbInstance();
        const today = todayInZone(clinic.tz);
        const appointments = db
            .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC")
            .all(clinic.id);
        const todayAppts = appointments.filter((a) => a.start_at && a.start_at.startsWith(today));
        const confirmedToday = todayAppts.filter((a) => a.status === "confirmed").length;
        const cancelledToday = todayAppts.filter((a) => a.status === "cancelled").length;
        const totalConfirmed = appointments.filter((a) => a.status === "confirmed").length;
        const totalRevenue = totalConfirmed * (clinic.price_list?.[0]?.price || 450);
        const conversations = db
            .prepare("SELECT * FROM conversation_state WHERE clinic_id = ?")
            .all(clinic.id);
        const activeConversations = conversations.length;
        const needsAttention = conversations.filter((c) => c.human_takeover === 1 || c.state === "escalate").length;
        const aiBookedCount = appointments.filter((a) => a.source === "whatsapp" && a.status === "confirmed").length;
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
                hours: Object.values(clinic.working_hours || {}).some((d) => Array.isArray(d) && d.length > 0),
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
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const db = getDbInstance();
        const doctor = req.query.doctor ? String(req.query.doctor) : null;
        const date = req.query.date ? String(req.query.date) : null;
        const status = req.query.status ? String(req.query.status) : null;
        let sql = "SELECT * FROM appointment WHERE clinic_id = ?";
        const params = [clinic.id];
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
        const appointments = db.prepare(sql).all(...params);
        res.json({ appointments });
    });
    /** Portal Manual Appointment Creation (Receptionist Walk-in) */
    app.post("/api/portal/appointments/manual", (req, res) => {
        const { name, phone, doctor_name, start_at, reason } = req.body;
        // The clinic comes from the session. It used to come from the request body, so any signed-in
        // portal user could book a patient into another clinic (or into clinic 1 by leaving it out).
        const clinicId = clinicScope(req);
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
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
            }
            catch (e) {
                logger.warn({ err: e, id: appt.id }, "could not schedule reminders for manual appt");
            }
            res.json({ ok: true, appointment: appt });
        }
        catch (err) {
            res.status(409).json({ error: err?.message || "تضارب في وقت الموعد المحجوز" });
        }
    });
    /** Portal Reminders List (Inspection & Verification) */
    app.get("/api/portal/reminders", (req, res) => {
        const clinicId = clinicScope(req);
        const appointmentId = req.query.appointment_id;
        const db = getDbInstance();
        let rows;
        if (appointmentId) {
            // Scoped to the caller's clinic: an appointment id alone used to return another clinic's
            // reminder rows, phone numbers included.
            rows = db
                .prepare("SELECT * FROM reminder WHERE appointment_id = ? AND clinic_id = ? ORDER BY scheduled_for ASC")
                .all(appointmentId, clinicId);
        }
        else {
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
        const { status, attendance_status, notes } = req.body;
        const db = getDbInstance();
        const now = new Date().toISOString();
        if (attendance_status) {
            const updated = updateAppointmentAttendance(id, attendance_status, notes, clinicId);
            if (!updated)
                return res.status(404).json({ error: "الموعد غير موجود" });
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
            if (info.changes === 0)
                return res.status(404).json({ error: "الموعد غير موجود" });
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
        const { attendance_status, notes } = req.body;
        if (!["scheduled", "arrived", "in_consultation", "completed", "no_show"].includes(attendance_status)) {
            return res.status(400).json({ error: "حالة الحضور غير صالحة" });
        }
        const updated = updateAppointmentAttendance(id, attendance_status, notes, clinicScope(req));
        if (!updated)
            return res.status(404).json({ error: "الموعد غير موجود" });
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
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const db = getDbInstance();
        const now = new Date().toISOString();
        const tz = clinic.tz || "Africa/Cairo";
        const todayStr = todayInZone(tz);
        // If there is currently a patient in consultation, mark them as completed
        const finishCurrent = req.body.finish_current !== false;
        if (finishCurrent) {
            db.prepare(`
        UPDATE appointment
        SET attendance_status = 'completed', completed_at = ?, updated_at = ?
        WHERE clinic_id = ? AND attendance_status = 'in_consultation'
      `).run(now, now, clinic.id);
        }
        // 1st Priority: Patient who already arrived and is in waiting room
        let nextAppt = db
            .prepare(`
      SELECT * FROM appointment
      WHERE clinic_id = ? AND start_at LIKE ? AND attendance_status = 'arrived' AND status = 'confirmed'
      ORDER BY start_at ASC LIMIT 1
    `)
            .get(clinic.id, `${todayStr}%`);
        // 2nd Priority: Next scheduled patient for today
        if (!nextAppt) {
            nextAppt = db
                .prepare(`
        SELECT * FROM appointment
        WHERE clinic_id = ? AND start_at LIKE ? AND (attendance_status = 'scheduled' OR attendance_status IS NULL) AND status = 'confirmed'
        ORDER BY start_at ASC LIMIT 1
      `)
                .get(clinic.id, `${todayStr}%`);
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
    // ---- Queue mode (2026-12-21): a clinic that runs on turns sees its queue in number order and
    // calls the next patient. Separate from the appointment panel above, which orders by slot time.
    app.get("/api/portal/queue", (req, res) => {
        const clinic = getClinicById(clinicScope(req));
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const day = typeof req.query.day === "string" && req.query.day ? req.query.day : queueNow(clinic).day;
        expireMissed(clinic, day);
        const tickets = openQueue(clinic, day).map((ticket) => ({
            id: ticket.id, number: ticket.number, name: ticket.name, phone: ticket.phone, status: ticket.status,
            ahead: aheadOf(ticket), estimate_at: estimateClock(clinic, ticket),
        }));
        res.json({ ok: true, queue_mode: Boolean(clinic.queue_mode), day, tickets, average_minutes: averageServiceMinutes(clinic, day) });
    });
    app.post("/api/portal/queue/call-next", (req, res) => {
        const clinic = getClinicById(clinicScope(req));
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const called = callNext(clinic);
        if (!called)
            return res.json({ ok: false, message: "لا يوجد أحد في الطابور" });
        writeAudit({ clinic_id: clinic.id, phone: called.phone, action: "queue_call_next", event_source: "admin",
            detail: { ticket: called.number, time: new Date().toISOString() } });
        res.json({ ok: true, called });
    });
    app.post("/api/portal/queue/ticket-status", (req, res) => {
        const clinic = getClinicById(clinicScope(req));
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const { id, status } = req.body;
        if (!id || !status)
            return res.status(400).json({ error: "id and status are required" });
        const updated = setTicketStatus(clinic, id, status);
        if (!updated)
            return res.status(409).json({ error: "that move is not allowed" });
        res.json({ ok: true, ticket: updated });
    });
    app.post("/api/portal/queue/close", (req, res) => {
        const clinic = getClinicById(clinicScope(req));
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        res.json({ ok: true, dropped: closeQueue(clinic) });
    });
    /** Portal Overview Stats (Tenant-Isolated) */
    /** Portal Appointments List (Tenant-Isolated) */
    app.get("/api/portal/appointments", (req, res) => {
        const clinicId = clinicScope(req);
        const db = getDbInstance();
        const appointments = db
            .prepare(`
      SELECT id, clinic_id, phone, name, reason, doctor_name, start_at, end_at, status, source, created_at, updated_at
      FROM appointment
      WHERE clinic_id = ?
      ORDER BY start_at DESC
    `)
            .all(clinicId);
        res.json({ ok: true, clinic_id: clinicId, appointments });
    });
    /** Portal Doctors and Services (Tenant-Isolated) */
    app.get("/api/portal/doctors-services", (req, res) => {
        const clinicId = clinicScope(req);
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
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
        const queryLang = req.query?.lang === "en" || req.query?.lang === "ar" ? req.query.lang : undefined;
        const cookieHeader = req.headers.cookie || "";
        const match = cookieHeader.match(/portal_lang=(ar|en)/);
        const lang = queryLang || match?.[1] || "ar";
        if (queryLang) {
            res.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
        }
        // A fresh install has no operator account yet, and the signup API already accepts the first
        // one with the flag off. Hiding the form here left a buyer with a page that says "ask your
        // operator" when no operator exists.
        res.type("html").send(renderLoginPageHtml(lang, { signupAllowed: selfServeSignupAllowed() || !hasAnyUser() }));
    });
    /** Clinic Workspace Selector (Multi-Clinic & Onboarding) */
    app.get("/select-clinic", (req, res) => {
        // The clinic list belongs to the signed-in user. It used to be rendered from ?email=, so
        // anyone could enumerate another account's clinics by guessing an address.
        const rawToken = extractToken(req);
        const payload = req.portalUser || (rawToken ? verifyPortalToken(rawToken) : null);
        const asked = req.query.email || "";
        if (!payload?.email) {
            return res.redirect("/login");
        }
        if (asked && asked.toLowerCase() !== String(payload.email).toLowerCase()) {
            return res.redirect("/login");
        }
        const email = String(payload.email);
        const userClinics = listClinicsForUser(email);
        const queryLang = req.query?.lang === "en" || req.query?.lang === "ar" ? req.query.lang : undefined;
        const cookieHeader = req.headers.cookie || "";
        const match = cookieHeader.match(/portal_lang=(ar|en)/);
        const lang = queryLang || match?.[1] || "ar";
        if (queryLang) {
            res.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
        }
        res.type("html").send(renderSelectClinicPageHtml(userClinics, email));
    });
    /** User Clinics Listing (Tenant-Isolated API) */
    app.get("/api/portal/user/clinics", (req, res) => {
        const asked = req.query.email || "";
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
    app.get([
        "/portal",
        "/portal/overview",
        "/portal/appointments",
        "/portal/inbox",
        "/portal/doctors-services",
        "/portal/knowledge-base",
        "/portal/channels",
        "/portal/analytics",
    ], (req, res) => {
        const clinicId = clinicScope(req);
        const clinic = getClinicById(clinicId);
        if (!clinic)
            return res.status(404).send("Clinic not found");
        const allClinics = visibleClinics(req);
        try {
            sweepOverdueAppointments(clinic.id);
        }
        catch (err) {
            logger.warn({ err, clinic_id: clinic.id }, "overdue no-show sweep failed");
        }
        const appointments = listAppointments({ clinicId: clinic.id });
        const queryLang = req.query?.lang === "en" || req.query?.lang === "ar" ? req.query.lang : undefined;
        const cookieHeader = req.headers.cookie || "";
        const match = cookieHeader.match(/portal_lang=(ar|en)/);
        const lang = queryLang || match?.[1] || "ar";
        if (queryLang) {
            res.setHeader("Set-Cookie", `portal_lang=${queryLang}; Path=/; Max-Age=31536000`);
        }
        const html = renderDashboardHtml(clinic, appointments, allClinics, lang, req.portalUser?.role ?? "owner");
        res.type("html").send(html);
    });
    /** Portal Knowledge Base List */
    app.get("/api/portal/users", (req, res) => {
        if (!ownerOnly(req, res))
            return;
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
        if (!ownerOnly(req, res))
            return;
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
        }
        catch (err) {
            const message = String(err?.message ?? "");
            if (/unique|constraint/i.test(message)) {
                res.status(409).json({ error: "البريد الإلكتروني مستخدم بالفعل" });
                return;
            }
            res.status(500).json({ error: "تعذر إنشاء الحساب" });
        }
    });
    app.patch("/api/portal/users/:id", (req, res) => {
        if (!ownerOnly(req, res))
            return;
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
        if (!ownerOnly(req, res))
            return;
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
        }
        catch (err) {
            // An id that belongs to another clinic: refuse rather than overwrite their answer.
            return res.status(404).json({ error: err?.message || "العنصر غير موجود" });
        }
        res.json({ ok: true, item });
    });
    /** Portal Knowledge Base Delete Item */
    app.delete("/api/portal/knowledge-base/:id", (req, res) => {
        if (!ownerOnly(req, res))
            return;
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
        if (!clinic)
            return res.status(404).json({ error: "Clinic not found" });
        const db = getDbInstance();
        const rows = db
            .prepare(`SELECT cs.customer_id, cs.state, cs.human_takeover, cs.last_interaction_at,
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
       LIMIT 100`)
            .all(clinic.id, "مريض", "$.name", clinic.id, clinic.id);
        const conversations = rows.map((r) => {
            const session = getSession(clinic.id, r.customer_id);
            // A conversation with no in-memory session still has its stored history (2026-12-13): the list
            // showed the placeholder «محادثة عبر واتساب» while the handover queue showed the patient's own
            // words for the same chat, which is exactly the sort of small wrongness that makes a
            // receptionist stop trusting the screen.
            const storedHistory = (() => {
                const st = getConversationStateAnyForm(r.customer_id, clinic.id);
                const hist = st?.context?.history;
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
        const { message } = req.body;
        if (!message || !message.trim())
            return res.status(400).json({ error: "الرسالة فارغة" });
        try {
            const clinicId = clinicScope(req);
            if (!clinicId)
                return res.status(403).json({ error: "clinic required" });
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
            const persisted = getConversationState(phone, clinicId) || getConversationState(cleanPhone, clinicId);
            const history = persisted?.context?.history || (session?.msgs ? [...session.msgs] : []);
            if (!history.some((m) => m.content === message && m.role === "assistant")) {
                history.push({ role: "assistant", content: message });
            }
            const newCtx = { ...(persisted?.context || {}), history };
            const idForms = phoneIdForms(phone);
            db.prepare(`UPDATE conversation_state
         SET context = ?, last_interaction_at = ?
         WHERE clinic_id = ? AND customer_id IN (${idForms.map(() => "?").join(", ")})`).run(JSON.stringify(newCtx), new Date().toISOString(), clinicId, ...idForms);
            res.json({ ok: true, phone, message });
        }
        catch (err) {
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
        }
        catch (err) {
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
    const handleChannelsStatus = async (_req, res) => {
        try {
            const [healthRes, qrRes, debugRes] = await Promise.allSettled([
                gwFetch("/health", { signal: AbortSignal.timeout(2500) }),
                gwFetch("/qr.json", { signal: AbortSignal.timeout(2500) }),
                gwFetch("/debug-session", { signal: AbortSignal.timeout(2500) }),
            ]);
            let isHealthy = false;
            let qrData = null;
            let debugData = null;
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
        }
        catch {
            res.json({ ok: false, connected: false, status: "offline" });
        }
    };
    app.get("/api/channels/status", handleChannelsStatus);
    app.get("/api/portal/channels/status", handleChannelsStatus);
    /** Disconnect WhatsApp session from portal */
    app.post("/api/portal/channels/disconnect", async (req, res) => {
        // The gateway holds the clinic's WhatsApp session: disconnecting it is an owner action.
        if (!ownerOnly(req, res))
            return;
        try {
            const resp = await gwFetch("/disconnect", { method: "POST" });
            const data = await resp.json().catch(() => ({ ok: false }));
            res.json(data);
        }
        catch (err) {
            res.status(500).json({ error: "gateway_offline" });
        }
    });
    /** Proxy /qr, /qr.json, /qrcode.min.js to gateway */
    app.get("/qr", async (req, res) => {
        if (!ownerOnly(req, res))
            return;
        if (qrRateLimited(req))
            return res.status(429).json({ error: "too_many_qr_requests" });
        try {
            const resp = await gwFetch("/qr");
            const html = await resp.text();
            res.type("html").send(html);
        }
        catch {
            res.status(502).send("Gateway offline");
        }
    });
    app.get("/qr.json", async (req, res) => {
        if (!ownerOnly(req, res))
            return;
        if (qrRateLimited(req))
            return res.status(429).json({ error: "too_many_qr_requests" });
        try {
            const resp = await gwFetch("/qr.json");
            const data = await resp.json().catch(() => ({ error: "no_qr" }));
            res.status(resp.status).json(data);
        }
        catch {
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
        }
        catch {
            res.status(404).type("application/javascript").send("");
        }
    });
    app.get("/qrcode.min.js", async (_req, res) => {
        try {
            const resp = await gwFetch("/qrcode.min.js");
            if (!resp.ok)
                throw new Error(`gateway answered ${resp.status}`);
            res.type("application/javascript").send(await resp.text());
        }
        catch {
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
        let targetClinicId = undefined;
        if (clinic_slug) {
            const c = getClinicBySlug(clinic_slug);
            if (c)
                targetClinicId = c.id;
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
            console.error(`[PORTAL AUTH] refusing session for ${email}: no clinic resolves (account clinic ${ownClinicId || "none"})`);
            return res.status(409).json({ error: "لا توجد عيادة مرتبطة بهذا الحساب" });
        }
        let token;
        try {
            token = signPortalToken({
                userId: auth.user.id,
                clinicId: primaryClinic.id,
                email: auth.user.email,
                role: auth.user.role,
            });
        }
        catch (err) {
            console.error("[PORTAL AUTH] Token generation failed:", err?.message || err);
            return res.status(500).json({
                error: "فشل إنشاء رمز الجلسة (تأكد من ضبط PORTAL_SESSION_SECRET في متغيرات البيئة)",
            });
        }
        setPortalCookie(req, res, token);
        // Dynamic routing: multiple clinics -> select-clinic, single clinic -> direct portal with dynamic clinic_id
        const redirectTo = userClinics.length > 1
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
        if (token)
            revokePortalToken(token);
        res.clearCookie("portal_token", { path: "/" });
        res.json({ ok: true });
    });
    /** Portal Auth Sign Up (Creates New Clinic + Owner Account with Hashed Password) */
    /** The signup form in the portal posts to /register; keep both paths working. */
    app.post("/api/portal/auth/register", (req, res, next) => res.redirect(307, "/api/portal/auth/signup"));
    app.post("/api/portal/auth/signup", (req, res) => {
        // Signup creates a clinic and its owner, so it is the same operator decision as the routes
        // above: closed by default, opened by ALLOW_SELF_SERVE_SIGNUP. The one exception is a fresh
        // install with no account at all - otherwise a buyer's first run has no way in.
        const anyUser = getDbInstance().prepare('SELECT COUNT(*) AS n FROM "user"').get().n > 0;
        if (!selfServeSignupAllowed() && anyUser) {
            return res.status(403).json({
                error: "التسجيل الذاتي متوقف (self-serve signup disabled: ALLOW_SELF_SERVE_SIGNUP=false). An operator creates clinics; ask them to set you up.",
            });
        }
        // The first-run exception is a privilege: whoever reaches this route first becomes the clinic
        // owner. It is granted to the machine itself (loopback) or to a request carrying the claim
        // code printed at boot, never to an anonymous request from the network (2026-12-10).
        if (!selfServeSignupAllowed() && !anyUser && !operatorMayClaimFirstRun(req)) {
            return res.status(403).json({
                error: "التسجيل الذاتي متوقف (self-serve signup disabled). Claim the fresh install from the server itself, or send the x-first-run-token header printed in the engine log.",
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
                error: "البريد الإلكتروني مسجّل بالفعل — سجّل الدخول أو استخدم بريدًا آخر (an account with this email already exists: sign in, or use another address)",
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
                    db.prepare("INSERT INTO first_run_claim (id, claimed_at) VALUES (1, ?)").run(new Date().toISOString());
                    firstRunClaim = true;
                }
                catch {
                    return res.status(403).json({
                        error: "التسجيل الذاتي متوقف (self-serve signup disabled: ALLOW_SELF_SERVE_SIGNUP=false). An operator creates clinics; ask them to set you up.",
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
            let token;
            try {
                token = signPortalToken({
                    userId: user.id,
                    clinicId: newClinic.id,
                    email: user.email,
                    role: user.role,
                });
            }
            catch (err) {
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
        }
        catch (err) {
            if (firstRunClaim) {
                try {
                    db.prepare("DELETE FROM first_run_claim WHERE id = 1").run();
                }
                catch {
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
                error: "التسجيل الذاتي للعيادات متوقف (self-serve signup disabled: ALLOW_SELF_SERVE_SIGNUP=false). An operator creates clinics.",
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
                    .all(email.toLowerCase().trim());
                if (existingUsers.length > 0) {
                    db.prepare(`INSERT INTO "user" (clinic_id, email, password_hash, role, active) VALUES (?, ?, ?, 'owner', 1)`).run(newClinic.id, email.toLowerCase().trim(), existingUsers[0].password_hash);
                }
            }
            res.json({ ok: true, clinic: newClinic });
        }
        catch (err) {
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
        if (!clinic)
            return res.status(404).send("Clinic not found");
        const appointments = getDbInstance()
            .prepare("SELECT * FROM appointment WHERE clinic_id = ? ORDER BY start_at DESC")
            .all(clinic.id);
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
        const rows = appointments.map((a) => [
            csvCell(a.id),
            csvCell(a.name || "مريض"),
            csvCell(a.phone),
            csvCell(a.doctor_name || "د. الكشف العام"),
            csvCell(formatTime12h(a.start_at)),
            csvCell(a.status === "confirmed" ? "مؤكد" : "ملغي"),
            csvCell(a.created_at || ""),
        ].join(","));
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
        if (!clinic)
            return res.status(404).json({ error: "clinic not found" });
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
                const audio = msg.mediaBase64;
                const mime = msg.mediaMime ?? "audio/ogg";
                logger.info({
                    phone: maskPhone(msg.phone),
                    kind: msg.kind,
                    mime,
                    base64Chars: audio?.length ?? 0,
                    bytes: audio ? Math.floor((audio.length * 3) / 4) : 0,
                }, audio ? "voice note received — transcribing" : "voice note arrived with no audio bytes — answering the notice");
                const said = audio ? await transcribeAudio(audio, mime).catch(() => "") : "";
                if (said && said.trim().length > 0) {
                    inbound = { ...msg, msgText: said.trim(), isMedia: false, kind: "text" };
                    logger.info({ phone: maskPhone(msg.phone), chars: said.trim().length }, "voice note transcribed");
                }
                else {
                    // A voice note we could not turn into words gets the honest "I can't hear this one" line,
                    // never the provider-failure apology (2026-12-11): a transcription problem is not an outage.
                    logger.warn({ phone: maskPhone(msg.phone), mime, base64Chars: audio?.length ?? 0 }, "voice note transcription empty — answering the notice line");
                    res.json({ reply: mediaNotice("voice", mime) });
                    return;
                }
            }
            if (inbound.isMedia || inbound.kind !== "text") {
                const mime = String(inbound.mediaMime ?? "");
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
                        }
                        catch {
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
                    logger.info({ phone: maskPhone(msg.phone), kind: inbound.kind, mime }, "patient media queued for staff review");
                    res.json({ reply: mediaReviewNotice(isPicture ? "image" : "document") });
                    return;
                }
                // Nothing the model could answer: name what arrived and ask for text (2026-12-11).
                res.json({ reply: mediaNotice(inbound.kind, inbound.mediaMime) });
                return;
            }
            const bodyText = String(inbound.msgText ?? "")
                .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
                .trim();
            if (bodyText.length === 0) {
                // A text message with no text in it: only zero-width characters and spaces (2026-12-11).
                // An empty body is never a reason to speak first (2026-12-17 live: a system event with no
                // words drew this notice to a stranger's chat seconds after pairing). Answer it only in a
                // chat that already has a conversation on record — there, silence would be the surprise.
                const emptyClinicId = eventClinicId(msg);
                const knownChat = getConversationStateAnyForm(msg.phone, emptyClinicId);
                if (!knownChat) {
                    logger.info({ phone: maskPhone(msg.phone), clinic: emptyClinicId }, "empty body from a chat with no prior turn — staying silent");
                    res.json({ reply: "" });
                    return;
                }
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
            // What the patient had already chosen, read before the turn can change it (2026-12-15).
            const heldAtEntry = getConversationStateAnyForm(msg.phone, logClinicId)?.context?.proposedSlot;
            logMessage(logClinicId, msg.phone.replace(/@.*$/, ""), "in", inbound.msgText ?? "");
            // Turns are queued per clinic and served round-robin, so a burst at one clinic delays only
            // that clinic's own patients (2026-12-09).
            const failedText = inbound.msgText ?? "";
            const failedLang = failedText && !/[\u0600-\u06FF]/.test(failedText) ? "en" : "ar";
            const failedPhone = msg.phone.replace(/@.*$/, "");
            let reply = "";
            const textTurnMeta = {};
            try {
                // One conversation at a time: two messages from the same patient in a row must not race
                // (2026-12-13).
                const conversationKey = `${logClinicId}:${failedPhone}`;
                reply = await turnQueue.run(logClinicId, () => handleTextMessage(inbound, textTurnMeta), conversationKey);
            }
            catch (err) {
                // Nothing thrown while serving one patient may reach the caller as a hang or the process as
                // an unhandled rejection (2026-12-10). The queue overflow and any other failure (a busy or
                // failing database, a bug) both end the same way: the patient gets the apology line, staff
                // see the message, and every other chat keeps being served.
                let finalErr = err;
                // A busy database is a wait, not a lost booking: the other writer finishes and the turn is
                // taken again once before anyone is told to resend (2026-12-10).
                if (!(err instanceof QueueOverflowError) && isBusyDatabaseError(err)) {
                    logger.warn({ phone: maskPhone(msg.phone), sqliteCode: sqliteCodeOf(err) }, "database busy — taking the turn again once");
                    // Nothing is journalled for the retry itself: a turn that recovers must not leave a line
                    // behind, or a count of the journal over-reports what was actually lost (2026-12-11).
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    try {
                        delete textTurnMeta.engineAuthored;
                        reply = await turnQueue.run(logClinicId, () => handleTextMessage(inbound, textTurnMeta));
                        finalErr = null;
                    }
                    catch (retryErr) {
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
                        error: sqliteCodeOf(finalErr) ?? String(finalErr?.message ?? finalErr),
                    });
                    if (finalErr instanceof QueueOverflowError) {
                        try {
                            recordSilentMessage(msg, "skipped", failedText);
                        }
                        catch { }
                    }
                    else {
                        logger.error({ phone: maskPhone(msg.phone), sqliteCode: sqliteCodeOf(finalErr), err: finalErr }, "turn failed — answering with the apology line instead of failing the request");
                        try {
                            recordSilentMessage(msg, "skipped", failedText);
                        }
                        catch { }
                    }
                    reply = transientReply(failedLang);
                }
            }
            // The last gate before a reply leaves the engine (2026-12-15, verifier): whatever path produced
            // it, a reply that defers the patient to a human must have a row behind it. This catches the
            // one-in-eleven case the earlier guard missed because a later rewrite changed the sentence
            // after the guard had already looked at it.
            if (typeof reply === "string" && reply.trim() && promisesStaffFollowUp(reply)) {
                reply = backPromiseWithRow(reply, msg, logClinicId, inbound.msgText ?? "");
            }
            // The store follows the screen, whatever produced the reply (2026-12-15, c7): if the sentence
            // prints a subset of the offered times, that subset is what a bare yes resolves against. This
            // lives at the last gate because the earlier copy sat inside an `action === "reply"` branch and a
            // model answering book-something walked past it.
            if (!textTurnMeta.engineAuthored && typeof reply === "string" && reply.trim()) {
                const rowNow = getConversationState(msg.phone, logClinicId);
                const ctxNow = (rowNow?.context ?? {});
                const list = ctxNow.offeredSlots;
                if (list?.times && list.times.length > 1) {
                    // The reply prints 12-hour times («9:00 صباحاً»), the store keeps 24-hour ("09:00"), so both
                    // spellings count as shown. Matching only the stored form narrowed the list to whichever
                    // times happened to have a leading zero already.
                    const printed = list.times.filter((t) => reply.includes(t) || reply.includes(t.replace(/^0/, "")));
                    if (printed.length >= 1 && printed.length < list.times.length) {
                        ctxNow.offeredSlots = { day: list.day ?? "", times: printed };
                        upsertConversationState(msg.phone, { state: (rowNow?.state ?? "choosing_slot"), context: ctxNow }, logClinicId);
                    }
                }
            }
            // The last gate for a booking claim (2026-12-15, c7 live): a patient may not be told they are
            // booked when no row exists. The earlier guard sits inside an `action === "reply"` branch, so a
            // model that answered book-something walked past it and the patient read «حجز لك موعد» with
            // nothing booked. This one is unconditional and checks the row, not the action.
            if (typeof reply === "string" && reply.trim()) {
                const claimsBookingDone = /(?:تم\s+(?:حجز|تأكيد)\s*(?:الموعد|الحجز|حجزك|موعدك)?|حجزتلك|حجزت\s+لك|حجز\s+لك\s+موعد|your\s+(?:booking|appointment)\s+(?:has been|is)\s+(?:confirmed|booked)|I(?:'ve| have)?\s+booked)/i;
                if (claimsBookingDone.test(reply) && !getActiveAppointmentByPhone(msg.phone, logClinicId)) {
                    const stripped = stripFalseCompletionClaim(reply) ?? reply;
                    reply = claimsBookingDone.test(stripped)
                        ? /[\u0600-\u06FF]/.test(String(inbound.msgText ?? ""))
                            ? "تمام، الحجز محتاج اسمك الأول: أحطه باسم مين؟"
                            : "Almost - I need your name before I can confirm it. What name shall I put on the booking?"
                        : stripped;
                }
            }
            // The turn tried to book without a name: hold the slot and ask (2026-12-15).
            {
                const nameKey = `${logClinicId}:${msg.phone.replace(/@.*$/, "")}`;
                if (nameNeededThisTurn.delete(nameKey) && !textTurnMeta.engineAuthored) {
                    reply = /[\u0600-\u06FF]/.test(String(inbound.msgText ?? ""))
                        ? "تمام، محتاج اسم حضرتك عشان أثبّت الحجز."
                        : "Sure — I need your name to confirm the booking.";
                }
            }
            // A dead-end acknowledgement mid-booking is a lost patient (2026-12-15, final acceptance): the
            // patient was shown times, gave a name, and read «تمام.» with nothing to answer. When the turn
            // wrote nothing and the reply is a bare acknowledgement that names no time, ask which of the
            // times actually offered.
            if (!textTurnMeta.engineAuthored && typeof reply === "string" && !getActiveAppointmentByPhone(msg.phone, logClinicId)) {
                const offeredCtx = getConversationStateAnyForm(msg.phone, logClinicId)?.context;
                const times = offeredCtx?.offeredSlots?.times ?? [];
                const asksForName = /اسم|name/i.test(reply);
                // An affirmation of a time the engine itself made («الموعد ده متاح») is the time on the
                // table, not a dead end: it must never be replaced by a fresh list.
                const affirms = /(?:^|[^\u0600-\u06FF])(?:متاح|available)/iu.test(reply) && !/(?:مش|غير|not)\s*متاح|not available|isn'?t available/i.test(reply);
                const namesNoTime = !/\d{1,2}[:.]\d{2}/.test(reply);
                // A reply that answers a question with a clinic fact is not a dead end (2026-12-16). Live
                // Arabic: «السعر كام؟» mid-booking was answered «الكشف بـ 200 جنيه.», and this guard read that
                // short sentence as an acknowledgement and replaced it with the menu question — the patient
                // asked the price and heard the bot ask its own question again. A price, an address, the
                // hours or the doctors answer the turn; the list stays on the table for the next one.
                const statesFact = /(?:\d+\s*(?:جنيه|ج\.م\.?|EGP|E£|LE|pounds?|USD|ريال|درهم)|\b(?:EGP|USD)\s*\d+|العنوان|address is|الدكاترة عندنا|الدكاتره عندنا|Our doctors|الدكتور هو|The doctor is|العيادة فاتحة|العيادة مقفولة|The clinic is open|The clinic is closed|ساعات العمل|working hours)/i.test(reply);
                // The fact has to answer the turn, not merely appear in it (2026-12-16, verifier). A patient
                // who asks how long a visit takes heard a price nobody asked for and lost the menu: the guard
                // could see a fact, not that the fact was asked for. Both halves are now required: the reply
                // states a clinic fact, and the patient's own message asked for that kind of fact.
                const patientText = String(inbound.msgText ?? "");
                // The patient's own words decide, not the shape a test used (2026-12-17, live): «مين الدكتور
                // اللي موجود؟» and «اقصد اسمه ايه» asked about the doctor in the singular and as a pronoun, so
                // neither counted as asking for a fact and a correct doctor list was replaced by the menu
                // question. Opening hours had the same hole: «السبت فاتحين؟» answered with the hours sentence
                // and then overwritten by «تحب أنهي وقت؟».
                const askedForThatFact = priceQuestionAsked(patientText) ||
                    /العنوان|فين العيادة|العياده فين|\baddress\b|where are you/i.test(patientText) ||
                    /ساعات العمل|بتفتحوا|بتفتح|بيفتح|بتقفلوا|لحد امتى|فاتحين|فاتحة|مفتوح|\bworking hours\b|\bopen\b|\bclose\b/i.test(patientText) ||
                    /الدكاترة|الدكاتره|الاطباء|الأطباء|الدكتور|الطبيب|دكتور|طبيب|\bdoctors?\b|\bphysicians?\b/i.test(patientText) ||
                    /(?:اقصد|يعني|قصدى|قصدك)\s*(?:اسمه|اسمها)|(?:اسمه|اسمها)\s*(?:ايه|إيه)/i.test(patientText);
                // A short acknowledgement, or a general "would you like to book?" — both leave a patient who
                // is mid-booking with nothing to answer about the times they were shown.
                const bareAck = !asksForName &&
                    !affirms &&
                    !(statesFact && askedForThatFact) &&
                    namesNoTime &&
                    ((reply.trim().length <= 60 && !/[?؟]/.test(reply)) ||
                        (/book|احجز|أحجز/i.test(reply) && reply.trim().length <= 140));
                if (times.length > 0 && bareAck) {
                    const arabicAck = /[\u0600-\u06FF]/.test(String(inbound.msgText ?? ""));
                    const day = String(offeredCtx?.offeredSlots?.day ?? "");
                    const list = times
                        .slice(0, 3)
                        .map((t) => formatTime12h(`${day}T${t}:00`, arabicAck ? "ar" : "en"))
                        .join(arabicAck ? "، " : ", ");
                    reply = arabicAck ? `تحب أنهي وقت؟ عندي ${list}.` : `Which time suits you? I have ${list}.`;
                }
            }
            // The turn tried to write a time it had already refused: say what is true (2026-12-15).
            {
                const refusedKey = `${logClinicId}:${msg.phone.replace(/@.*$/, "")}`;
                const refusedSlot = refusedBookingThisTurn.get(refusedKey);
                if (refusedSlot) {
                    refusedBookingThisTurn.delete(refusedKey);
                }
                if (refusedSlot && !textTurnMeta.engineAuthored) {
                    const arabic = /[\u0600-\u06FF]/.test(String(inbound.msgText ?? ""));
                    const refusedClinic = getClinicById(logClinicId);
                    const day = String(refusedSlot.start_at).slice(0, 10);
                    const openings = refusedClinic
                        ? listAvailableSlots(day, refusedClinic, null)
                            .filter((sl) => sl.start_at !== refusedSlot.start_at)
                            .slice(0, 3)
                            .map((sl) => formatTime12h(sl.start_at, arabic ? "ar" : "en"))
                        : [];
                    const when = `${dateLabel(refusedSlot.start_at, arabic ? "ar" : "en")} ${arabic ? "الساعة" : "at"} ${formatTime12h(refusedSlot.start_at, arabic ? "ar" : "en")}`;
                    reply = openings.length
                        ? arabic
                            ? `معلش، ${when} مش متاح. عندي ${openings.join("، ")}. تحب أنهي واحد؟`
                            : `Sorry, ${when} isn't available. I have ${openings.join(", ")}. Which one suits you?`
                        : arabic
                            ? `معلش، ${when} مش متاح. تحب أنهي يوم ووقت يناسبك؟`
                            : `Sorry, ${when} isn't available. Which day and time suit you?`;
                }
            }
            // A reply that says the appointment is booked, when no appointment exists, is a lie the patient
            // will discover at the desk (2026-12-15, verifier: «تم حجز موعدك» with the patient stored as
            // «مريض»). Ask for the name instead.
            const saysBooked = typeof reply === "string" &&
                (/تم حجز|حجزت لك|تم تأكيد الحجز|تم تسجيل حجز|booked|confirmed your appointment/i.test(reply) || claimsBooking(reply));
            if (!textTurnMeta.engineAuthored && saysBooked && !getActiveAppointmentByPhone(msg.phone, logClinicId)) {
                const arabic = /[\u0600-\u06FF]/.test(String(inbound.msgText ?? ""));
                // The time being held is what the name completes. Asking for a name with nothing held is a
                // dead end: the patient answers and there is still nothing to book (2026-12-15).
                const heldNow = getConversationStateAnyForm(msg.phone, logClinicId)?.context?.proposedSlot;
                if (heldNow?.start_at && heldNow?.end_at) {
                    markNameOwed(msg.phone, logClinicId, heldNow);
                    reply = arabic
                        ? "تمام، محتاج اسم حضرتك عشان أثبّت الحجز."
                        : "Sure — I need your name to confirm the booking.";
                }
                else {
                    reply = arabic
                        ? "لسه محصلش حجز. تحب أحجزلك أنهي يوم والساعة كام؟"
                        : "Nothing is booked yet. Which day and time suit you?";
                }
            }
            // A time the patient chose is never replaced by a ladder of other openings (2026-12-15): if a
            // slot is held for this chat and the final reply offers several other times without the held
            // one, the held time is what the turn is about. Last gate, so no branch can undo it.
            if (!textTurnMeta.engineAuthored && typeof reply === "string" && reply.trim()) {
                const held = heldAtEntry ??
                    getConversationStateAnyForm(msg.phone, logClinicId)?.context?.proposedSlot;
                const patientText = String(inbound.msgText ?? "");
                // Only a bare "I want to book" keeps the held time: a message that names another day, or a
                // time, is about that other day or time (2026-12-15 — this rule must not swallow a request
                // for tomorrow when the held slot is today).
                const aboutHeldOnly = isBookingRequestText(patientText) &&
                    !statedClockTime(patientText) &&
                    !/(?:بكرة|بكره|غدا|غداً|اليوم|بعد بكرة|بعد بكره|الاحد|الأحد|الاتنين|الاثنين|الثلاث|الاربع|الأربع|الخميس|الجمعه|الجمعة|السبت|يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر|tomorrow|today|sunday|monday|tuesday|wednesday|thursday|friday|saturday|january|february|march|april|may|june|july|august|september|october|november|december)/iu.test(patientText);
                if (held && aboutHeldOnly) {
                    const clocks = reply.match(/\d{1,2}[:.]\d{2}/g) ?? [];
                    const heldClock = held.start_at.slice(11, 16);
                    const distinct = new Set(clocks.map((c) => c.replace(".", ":")));
                    if (distinct.size >= 2 && !distinct.has(heldClock)) {
                        const lang = /[\u0600-\u06FF]/.test(String(inbound.msgText ?? "")) ? "ar" : "en";
                        reply = heldTimeAsk(held.start_at, lang);
                    }
                }
            }
            // The last gate also owns the duplicate rule (2026-12-15): whatever path composed the line, the
            // patient never reads the same sentence twice in a row. Tracked here because this is the one
            // place every reply passes through, and because the per-turn context is rewritten mid-turn.
            if (typeof reply === "string" && reply.trim()) {
                const key = `${logClinicId}:${msg.phone.replace(/@.*$/, "")}`;
                const previous = lastSentLine.get(key);
                // The engine's own honest lines may repeat: after two failed turns the only true thing to say
                // is the same apology, and dressing it up would be worse (2026-12-15).
                const honestLine = /حدث خطأ مؤقت|مقدرتش أوصل سؤالك|something went wrong|couldn't reach the clinic team/i.test(reply);
                if (!textTurnMeta.engineAuthored && previous && previous === reply.trim() && !honestLine) {
                    reply = /[\u0600-\u06FF]/.test(reply) ? `معلش، أوضح تاني: ${reply}` : `To be clear: ${reply}`;
                }
                lastSentLine.set(key, reply.trim());
                if (lastSentLine.size > 5000)
                    lastSentLine.clear();
            }
            if (typeof reply === "string" && reply.trim()) {
                logMessage(logClinicId, msg.phone.replace(/@.*$/, ""), "out", reply);
            }
            // The very last thing before the text leaves the engine: no name question without a hold that
            // carries a day and a time (2026-12-25, parent - it leaked 3 in 10 on the retry build because
            // the earlier copy of this gate ran before other rewrites). Every route ends here.
            {
                const heldNow = readPendingModelBooking(getConversationStateAnyForm(msg.phone, logClinicId)?.context
                    ?.pendingModelBooking);
                const before = reply;
                reply = gateNameQuestion(reply, Boolean(heldNow && heldNow.day && heldNow.time), inbound.msgText ?? "");
                if (reply !== before)
                    textTurnMeta.engineAuthored = true;
            }
            // The claim must match the write (2026-12-25, parent): a reply that says the clinic has been
            // alerted only goes out when a row for this patient was actually written this turn. Otherwise
            // the sentence is removed - the same rule that made a cancel say what the row says.
            if (typeof reply === "string" && reply.trim()) {
                const alertClaim = /(?:حولت استفسارك|أبلغت فريق العيادة|ابلغت فريق العيادة|هيتواصلوا معاك|هيتواصل معاك|تم إبلاغ|تم ابلاغ|فريق العيادة اتبلّغ|فريق العيادة اتبلغ|told the clinic team|alerted the clinic team|the clinic team has been (?:alerted|told)|passed (?:it|this|your message) to the (?:clinic )?team|forwarded (?:it|this|your (?:question|message)) to the team)/iu;
                if (alertClaim.test(reply)) {
                    const wrote = getDbInstance()
                        .prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ? AND phone_key(phone) = phone_key(?) AND created_at >= ?")
                        .get(logClinicId, msg.phone.replace(/@.*$/, ""), new Date(Date.now() - 3 * 60_000).toISOString());
                    if (!wrote || Number(wrote.n) === 0) {
                        const kept = reply
                            .split(/(?<=[.!؟?])\s+/u)
                            .filter((sentence) => !alertClaim.test(sentence))
                            .join(" ")
                            .trim();
                        const lang = /[\u0600-\u06FF]/.test(String(inbound.msgText ?? "")) ? "ar" : "en";
                        reply = kept || (lang === "ar" ? "أنا هنا أساعدك. قولّي تحب تعمل إيه." : "I'm here to help. Tell me what you'd like to do.");
                        textTurnMeta.engineAuthored = true;
                    }
                }
            }
            const body = engineReplySchema.safeParse({ reply });
            res.json(body.success ? body.data : { reply: TEXT_ONLY_NOTICE });
        }
        finally {
            releaseMedia?.();
        }
    });
    // Last stop for anything a handler threw (2026-12-10): log it, answer the caller, keep serving.
    app.use((err, req, res, _next) => {
        if (res.headersSent)
            return;
        const type = err?.type;
        if (type === "entity.too.large") {
            res.status(413).json({ error: "payload_too_large" });
            return;
        }
        if (type === "entity.parse.failed" || type === "request.size.invalid") {
            res.status(400).json({ error: "invalid_json" });
            return;
        }
        const sqliteCode = err?.code;
        logger.error({ err, path: req.path, sqliteCode }, "request failed");
        res.status(500).json({ error: "internal_error" });
    });
    return app;
}
