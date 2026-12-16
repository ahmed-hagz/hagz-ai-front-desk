import { isValidPatientName } from "./nameValidator.js";
import { isBareYes, isFreshBookingIntent } from "./guards.js";
/**
 * Conversation state machine (T022, US1) — the booking flow (FR-03, FR-05).
 *
 * Pure logic: the machine holds no DB handle and opens no sockets. It takes an injected
 * `llm` proposer (plus optional slot re-validator and committer), so this suite runs on a
 * typecheck-only box with no better-sqlite3 and no network (research.md R11).
 *
 * The LLM only PROPOSES (intent + an Arabic reply + a candidate slot); the engine stays
 * the source of truth (llm-llm.md):
 *   - a proposed slot is re-validated via the injected `validateSlot` (production:
 *     booking.revalidateSlot) before it can become the context's booking (FR-003);
 *   - nothing is written until the customer's explicit second confirmation (FR-05);
 *   - an `escalate` action / low confidence / any booking-step the machine cannot
 *     continue on moves to `escalate` — never a guess (constitution II, FR-013/014).
 *
 * The state flow (data-model.md):
 *   welcome → choosing_slot → collecting_details → confirming → done
 *       │   uncertainty / LLM failure      ──────────────► escalate
 *       └────── (stale > N ms) ─────────────────────────► welcome
 */
import { type LlmReply, type LlmSlot, LLM_MIN_CONFIDENCE } from "./llm.js";
import { dateLabel } from "./dateLabel.js";
import { choiceTrace } from "./choiceTrace.js";
import { isAffirmative, namesClockTime, parseTargetDate } from "./flows.js";
import { engineNowMs } from "@ai-front-desk/contracts";

export type ConversationStateValue =
  | "welcome"
  | "ask_reason"
  | "choosing_slot"
  | "collecting_details"
  | "confirming"
  | "done"
  | "escalate";

/** How the patient came to choose a time. */
export type SlotChoiceSource = "named" | "affirmed";

/**
 * The time the patient actually chose, and how they chose it (2026-12-15, final acceptance).
 *
 * This is the only thing a write may be for. `named` means the patient wrote the time in their own
 * message; `affirmed` means the engine put exactly one time on the table and the patient agreed to
 * it. A list of times that the patient answered with a bare yes, or a name, or a model's own pick of
 * the first alternative, chooses nothing — and the record stays empty so the write cannot happen.
 */
export interface ChosenSlot {
  start_at: string;
  end_at: string;
  source: SlotChoiceSource;
}

/**
 * Does the patient's own message name this clock time? «5:30», «5.30», «الساعة 17:30», «6 المغرب».
 * Used only to label the record `named`; the record itself is set by the machine.
 */
function messageNamesClock(message: string, startAt: string): boolean {  const hhmm = String(startAt ?? "").slice(11, 16);
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return false;
  const [h, m] = hhmm.split(":");
  const t = String(message ?? "").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  // Both spellings of the hour: «15:00» and «3 العصر» are the same time to a patient.
  const hours = [...new Set([String(Number(h)), String(Number(h) % 12 || 12)])];
  for (const hh of hours) {
    if (new RegExp(`(?:^|[^\\d])0?${hh}\\s*[:.]\\s*${m}(?!\\d)`).test(t)) return true;
    if (m === "00") {
      if (new RegExp(`(?:الساعة|الساعه|at)\\s*0?${hh}(?![:.\\d])`, "i").test(t)) return true;
      if (
        new RegExp(
          // «3 بعد الضهر» is the same three o'clock as «3 العصر» (2026-12-16): the period word may be
          // preceded by «بعد», and without that the choice was never recorded, so the accepted time was
          // forgotten on the name turn.
          `(?:^|[^\\d])0?${hh}\\s*(?:بعد\\s*)?(?:المغرب|العصر|الضهر|الظهر|بالليل|بالعشية|الصبح|صباح|مساء|am|pm)`,
          "i",
        ).test(t)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** `named` when the patient's own message carries this clock time, `affirmed` otherwise. */
export function choiceSourceFor(message: string, slot: { start_at?: string }): SlotChoiceSource {
  return messageNamesClock(message, String(slot?.start_at ?? "")) ? "named" : "affirmed";
}

/** Does the patient's own message name this clock time? Exported for the one recorder. */
export function patientNamedThisClock(message: string, startAt: string): boolean {
  return messageNamesClock(String(message ?? ""), String(startAt ?? ""));
}

export interface ConversationContext {
  proposedSlot?: LlmSlot;
  /** The time the patient chose. `commitBooking` writes nothing else (2026-12-15). */
  chosenSlot?: ChosenSlot;
  reason?: string | null;
  name?: string;
  phone?: string;
  /** Phase 2: the doctor selected by the patient. */
  doctorName?: string;
  /** The day and times the engine last offered, so the model cannot drift off them (2026-12-10). */
  offeredSlots?: { day: string; times: string[] };
  /** Set when the write moved an appointment the patient already had, instead of adding one. */
  movedFrom?: string;
  movedTo?: string;
  /** Set when the slot asked for is the appointment the patient already holds. */
  alreadyAtSlot?: boolean;
  /** The service the patient themselves chose, as opposed to one the model inferred. */
  patientService?: string;
  lastRaw?: string;
  humanTakeover?: boolean; // US3: true when human has taken over this conversation
  language?: "ar" | "en";
  /** True once the bot has asked the patient to confirm a specific slot it picked for them. */
  timeConfirmAsked?: boolean;
  /**
   * A day the patient named that had already passed this year, waiting for them to say whether they
   * mean the coming one (2026-12-11). The bot asks; nothing is booked until they answer.
   */
  pendingRolledDate?: { date: string };
}

export interface LlmCallMessage {
  /** Structurally `llm.ChatMessage` — narrow so a real `askLLM` instantiates cleanly. */
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ConversationOptions {
  /** Engine's one-call-per-turn LLM proposer (llm.askLLM in production). */
  llm: (messages: LlmCallMessage[]) => Promise<LlmReply>;
  /** Clock — injectable for the stale test. */
  now?: () => Date;
  /** Idle time after which a flow resets to `welcome` (FR-03). Default 30 min. */
  staleAfterMs?: number;
  /** FR-003 gate for a candidate slot; production: booking.revalidateSlot. */
  validateSlot?: (slot: NonNullable<LlmSlot>) => boolean;
  slotRefusal?: (slot: NonNullable<LlmSlot>) => any;
  patientAccepted?: (message: string) => boolean;
  /** Performs the confirmed write (appointment + audit); production wired at T024. */
  commit?: (ctx: ConversationContext) => void | Promise<void>;
  /** Performs cancellation of active booking. */
  cancel?: (ctx: ConversationContext) => void | Promise<void>;
  /** Performs rescheduling of active booking. */
  reschedule?: (ctx: ConversationContext, newSlot: NonNullable<LlmSlot>) => void | Promise<void>;
  /**
   * Does this patient message name a clock time? When it does not (the patient only said «الصبح»),
   * the engine shows the slot it picked and asks for a yes before writing anything. Ahmed's call,
   * 2026-12-10: a patient who says "I never said 9" is a complaint, and a confirm turn is cheap.
   */
  patientNamedTime?: (message: string) => boolean;
  /** What the patient already holds at this exact slot, as a ready label, or null. */
  existingAtSlot?: (slot: NonNullable<LlmSlot>) => string | null;
}

/**
 * MVP heuristic for the FR-05 explicit second confirmation: if the customer's own
 * message contains an Arabic negative the booking is refused and the flow loops back
 * to gather details again (no write). This is a safety net: the LLM's escalate
 * action and confidence are already checked before this point.
 */
const REFUSAL_PATTERN = /(مش عايز|منتش|لاء|مفيش|مش|لا|no|cancel|nevermind|don't|dont)/i;

/** A booking lost a race for its slot (someone else confirmed it first). */
function isSlotTaken(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  const code = (err as { code?: string })?.code;
  return name === "AppointmentConflictError" || code === "BOOKING_CONFLICT";
}

function slotTakenReply(lang: ConversationContext["language"]): string {
  if (lang === "en") {
    return "That time is no longer available, so it is not booked for you. Would you like me to find you the next available appointment?";
  }
  return "الوقت ده مبقاش متاح (اتحجز من حد تاني أو عدّى)، فمش محجوز لك. تحب أشوفلك أقرب موعد تاني؟";
}

/**
 * The patient's own appointment is the "conflict" (2026-12-10). Telling them someone else took
 * the time would be a lie about their own booking, so name it and offer the three real moves.
 */
function alreadyBookedReply(lang: ConversationContext["language"], label: string): string {
  if (lang === "en") {
    return `You already have an appointment at that time: ${label}. That is your own booking, so nothing new was created. Would you like to cancel it, move it to another time, or keep it as it is?`;
  }
  return `انت عندك معاد في الوقت ده أصلاً: ${label}. ده حجزك انت، فمفيش حجز جديد اتضاف. تحب تلغيه، تحوّله لوقت تاني، ولا تسيبه زي ما هو؟`;
}

export class Conversation {
  private readonly llm: (messages: LlmCallMessage[]) => Promise<LlmReply>;
  private readonly now: () => Date;
  private readonly staleAfterMs: number;
  private readonly validateSlot?: (slot: NonNullable<LlmSlot>) => boolean;
  /** Does the patient's own message accept a time? An offer turn never writes (2026-12-11 round 26). */
  private readonly patientAccepted?: (message: string) => boolean;
  private readonly commit?: (ctx: ConversationContext) => void | Promise<void>;
  private readonly cancel?: (ctx: ConversationContext) => void | Promise<void>;
  private readonly reschedule?: (ctx: ConversationContext, newSlot: NonNullable<LlmSlot>) => void | Promise<void>;
  private readonly patientNamedTime?: (message: string) => boolean;
  private readonly existingAtSlot?: (slot: NonNullable<LlmSlot>) => string | null;

  private stateValue: ConversationStateValue = "welcome";
  private didWrite = false;
  private lastInteraction: Date;
  public msgs: LlmCallMessage[] = [];
  private humanTakeover = false;
  /** Set when the commit lost a race for the slot; read by `handle`. */
  private slotTaken = false;
  /** The slot the failed write was for, so the reply can name it. */
  private conflictSlot?: NonNullable<LlmSlot>;
  /** True when the last write attempt lost the slot, so nothing was booked. */
  private slotLost = false; // US3: when true, LLM is bypassed and human owns the conversation

  readonly context: ConversationContext = {};

  constructor(opts: ConversationOptions) {
    this.llm = opts.llm;
    this.now = opts.now ?? (() => new Date(engineNowMs()));
    this.staleAfterMs = opts.staleAfterMs ?? 30 * 60_000;
    this.validateSlot = opts.validateSlot;
    this.patientAccepted = opts.patientAccepted;
    this.slotRefusal = opts.slotRefusal;
    const commit = opts.commit;
    this.commit = commit
      ? async (ctx: ConversationContext) => {
          try {
            await commit(ctx);
            this.slotLost = false;
          } catch (err) {
            if (!isSlotTaken(err)) throw err;
            this.slotTaken = true;
            this.slotLost = true;
            this.conflictSlot = ctx.proposedSlot ?? undefined;
          }
        }
      : undefined;
    this.cancel = opts.cancel;
    this.reschedule = opts.reschedule;
    this.patientNamedTime = opts.patientNamedTime;
    this.existingAtSlot = opts.existingAtSlot;
    this.lastInteraction = this.now();
  }

  /**
   * A slot the model chose on the patient's behalf must be shown before it is written, unless the
   * patient named the time themselves or has already been asked once (their yes is the answer).
   */
  private needsTimeConfirmation(message: string): boolean {
    if (!this.patientNamedTime) return false;
    if (this.context.timeConfirmAsked) return false;
    if (this.patientNamedTime(message)) return false;
    this.context.timeConfirmAsked = true;
    return true;
  }

  private confirmSlotReply(reply: LlmReply, slot: NonNullable<LlmSlot>): LlmReply {
    const lang = this.context.language ?? "ar";
    const date = dateLabel(slot.start_at, lang);
    const h = parseInt(slot.start_at.slice(11, 13), 10);
    const m = slot.start_at.slice(14, 16);
    const h12 = h % 12 === 0 ? 12 : h % 12;
    const suffix = lang === "en" ? (h < 12 ? "AM" : "PM") : h < 12 ? "صباحاً" : h < 17 ? "ظهراً" : "مساءً";
    const when = `${h12}:${m} ${suffix}`;
    return {
      ...reply,
      action: "reply",
      slot: null,
      reply:
        lang === "en"
          ? `Shall I book ${date} at ${when}? Reply "yes" and I will confirm it.`
          : `أحجزلك ${date} الساعة ${when}؟ رد بـ "أيوه" وأنا أثبّت الحجز.`,
    };
  }

  /**
   * Continue a flow that outlived the process (2026-12-11).
   *
   * The engine writes state and context after every turn, and nothing ever read them back: a
   * restart greeted the patient again and dropped the flow state, the name, the chosen doctor, the
   * pending slot and the times that had been offered. The caller decides whether the stored
   * conversation is recent enough to resume.
   */
  restore(
    state: ConversationStateValue,
    context: Partial<ConversationContext> | null | undefined,
    history?: LlmCallMessage[] | null,
  ): void {
    if (state) this.stateValue = state;
    if (context && typeof context === "object") {
      const { history: _ignored, ...fields } = context as ConversationContext & { history?: unknown };
      Object.assign(this.context, fields);
    }
    if (Array.isArray(history) && history.length > 0) {
      this.msgs = history
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .slice(-20);
    }
  }

  get state(): ConversationStateValue {
    return this.stateValue;
  }

  /**
   * Record the time the patient chose, at the moment the machine accepts it (2026-12-15).
   *
   * The record is what `commitBooking` reads, so it has to be set wherever a slot becomes the
   * patient's — and it has to be persisted with the rest of the context, or a restart, a resume or a
   * name given on the next turn would find nothing to write and drop a booking the patient made.
   */
  recordChoice(slot: NonNullable<LlmSlot>, message: string, source: SlotChoiceSource): boolean {
    const said = String(message ?? "");
    const before = this.context.chosenSlot ?? null;
    // No message, no record (2026-12-15). The record is written only from the patient's own words
    // for this turn: "named" needs the message to carry that clock time, "affirmed" needs the
    // message to be an affirmation. The model's text is never evidence.
    const namedHere = messageNamesClock(said, slot.start_at);
    const ok = source === "named" ? namedHere : this.isAffirmation(said);
    if (!ok || !said.trim()) {
      choiceTrace("write-refused", {
        where: "conversation.handle",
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
    this.context.chosenSlot = { start_at: slot.start_at, end_at: slot.end_at, source };
    choiceTrace("write", {
      where: "conversation.handle",
      slot: slot.start_at,
      source,
      from: source === "named" ? "patient's words" : "affirmation of one offered time",
      message: said,
      recordBefore: before?.start_at ?? null,
    });
    return true;
  }

  /** A message that affirms one time already on the table. */
  private isAffirmation(message: string): boolean {
    const said = String(message ?? "").trim();
    if (!said) return false;
    return isBareYes(said) || namesClockTime(said) || isAffirmative(said);
  }


  /**
   * The patient is being shown a fresh list: nothing is chosen until they pick one.
   *
   * A request the patient named is theirs, and a message that names no time and no day cannot
   * release it (2026-12-15, parent). A re-ask to book, a re-offer or a model reply used to wipe a
   * held 6 PM and offer tonight's last slot instead. Clearing is only correct when the patient
   * changes what they want, or the slot is genuinely gone; the refusal is traced so the next run
   * shows which caller tried.
   */
  clearChoice(): boolean {
    const chosen = this.context.chosenSlot;
    if (chosen) {
      const said = String(this.context.lastRaw ?? "");
      const namesSomething = namesClockTime(said) || !!parseTargetDate(said, "Africa/Cairo")?.date;
      if (chosen.source === "named" && !namesSomething && chosen.start_at >= new Date(engineNowMs()).toISOString().slice(0, 16)) {
        choiceTrace("clear-refused", {
          where: "conversation",
          slot: chosen.start_at,
          source: chosen.source,
          message: said,
        });
        return false;
      }
      choiceTrace("clear", {
        where: "conversation",
        slot: chosen.start_at,
        source: chosen.source,
        message: said,
      });
    }
    this.context.chosenSlot = undefined;
    return true;
  }

  /** `named` when the patient's own message carries this clock time, `affirmed` otherwise. */
  private choiceSource(slot: NonNullable<LlmSlot>, message: string): SlotChoiceSource {
    return messageNamesClock(message, slot.start_at) ? "named" : "affirmed";
  }

  /**
   * May this slot be recorded as the patient's choice (2026-12-15)?
   *
   * Only two things make a choice: a time in the patient's own message, or their agreement to the
   * ONE time the bot had put in front of them. The message they are answering is the bot's previous
   * reply — not this turn's, which the model wrote after seeing their answer. A reply that printed
   * several times was a question, and a yes to a question does not pick one; a hold recovered after
   * a glitch is the engine's guess, not the patient's choice.
   */
  private patientChose(slot: NonNullable<LlmSlot>, message: string): boolean {
    if (messageNamesClock(message, slot.start_at)) return true;
    if (!(this.patientAccepted?.(message) ?? true)) return false;
    const assistants = this.msgs.filter((m) => m.role === "assistant" && String(m.content ?? "").trim());
    const answered = assistants[assistants.length - 2];
    if (!answered) return false;
    const clocks = new Set<string>();
    for (const m of String(answered.content).matchAll(/(\d{1,2})\s*[:.]\s*(\d{2})/g)) {
      clocks.add(`${String(Number(m[1])).padStart(2, "0")}:${m[2]}`);
    }
    // The bot printed nothing (a plain «حاضر»): one held slot was the only thing on the table.
    if (clocks.size === 0) return true;
    return clocks.size === 1 && messageNamesClock(String(answered.content), slot.start_at);
  }

  get committedWrite(): boolean {
    // A write that lost its slot is not a write: nothing was booked, and the dashboard, the
    // reminders and the reply must all agree on that.
    return this.didWrite && !this.slotLost;
  }

  /**
   * Move the flow state from outside the state machine (2026-12-11). A booking the engine makes
   * itself — a bare yes to times it printed — ends in `done` just like one the model proposed.
   */
  setState(state: ConversationStateValue): void {
    this.stateValue = state;
  }

  /** US3: Check if human has taken over this conversation. */
  get isHumanTakeover(): boolean {
    return this.humanTakeover;
  }

  /** US3: Set human takeover flag. When true, LLM is bypassed. */
  setHumanTakeover(value: boolean): void {
    this.humanTakeover = value;
    this.context.humanTakeover = value;
  }

  /** Reset an idle flow back to `welcome` (FR-03 stale rule). */
  tick(at: Date): void {
    if (this.isFlowActive() && this.isIdle(at)) {
      this.resetFlow();
    }
  }

  async handle(message: string): Promise<LlmReply> {
    const reply = await this.handleInner(message);
    if (!this.slotTaken) return reply;
    this.slotTaken = false;
    const lost = this.conflictSlot;
    this.conflictSlot = undefined;
    // The patient already holds this slot themselves: nothing was taken by anyone else, and
    // nothing new was written. Name their appointment and offer cancel / move / keep (2026-12-10).
    const mine = lost && this.existingAtSlot ? this.existingAtSlot(lost) : null;
    this.context.proposedSlot = undefined;
    if (mine) {
      // Back to a neutral state so the next turn is read normally: cancel and reschedule are
      // code flows in server.ts and do not need this booking attempt to stay open.
      this.stateValue = "welcome";
      return { ...reply, action: "reply", slot: null, reply: alreadyBookedReply(this.context.language, mine) };
    }
    // Someone else took the slot between the availability check and the write. The booking did
    // not happen, so the reply must not say it did, and the flow stays open for another time.
    this.stateValue = "choosing_slot";
    return { ...reply, action: "reply", slot: null, reply: slotTakenReply(this.context.language) };
  }

  private async handleInner(message: string): Promise<LlmReply> {
    const at = this.now();

    // Stale session rule: any active flow idle past the timeout restarts at `welcome`.
    if (this.isFlowActive() && this.isIdle(at)) {
      this.resetFlow();
    }

    this.msgs.push({ role: "user", content: message });
    this.context.lastRaw = message;

    // US3: If human has taken over, bypass LLM and remain completely silent.
    // US3: If an admin explicitly toggled human takeover in the dashboard, stay silent.
    if (this.humanTakeover) {
      // Check if user is asking to start fresh with the bot
      // Every spelling of the same request, hamza or not (2026-12-11).
      const isFreshIntent = isFreshBookingIntent(message);
      if (!isFreshIntent) {
        const silentReply: LlmReply = {
          intent: "other",
          confidence: 1.0,
          action: "reply",
          patient_name: null,
          doctor_name: null,
          reply: "",
          slot: null,
          reason: null,
        };
        this.msgs.push({ role: "assistant", content: "" });
        this.lastInteraction = at;
        return silentReply;
      }
      // If user clearly initiated a new booking request, unlock session
      this.humanTakeover = false;
      this.stateValue = "welcome";
    }

    const reply = await this.llm(this.msgs);
    // A name the model extracted passes the same gate as one the patient typed (2026-12-11 round 20):
    // «تمام» and «أيوه» came back as patient_name and were written onto the appointment and the
    // customer row. A name that fails the gate is treated as no name at all, so the engine asks.
    if (reply.patient_name && !isValidPatientName(reply.patient_name)) {
      reply.patient_name = null;
    }
    this.msgs.push({ role: "assistant", content: reply.reply });
    this.lastInteraction = at;

    if (reply.patient_name) {
      this.context.name = reply.patient_name;
    }
    if (reply.doctor_name) {
      this.context.doctorName = reply.doctor_name;
    }

    // Never guess (constitution II): escalate on uncertainty / emergency.
    if (reply.action === "escalate" || reply.confidence < LLM_MIN_CONFIDENCE) {
      this.stateValue = "escalate";
      this.humanTakeover = true;
      this.context.humanTakeover = true;
      return reply;
    }

    if (reply.action === "cancel-booking") {
      await this.cancel?.(this.context);
      this.stateValue = "done";
      return reply;
    }

    if (reply.action === "reschedule-booking") {
      if (reply.slot && this.acceptsSlot(reply.slot)) {
        this.context.proposedSlot = reply.slot;
        await this.reschedule?.(this.context, reply.slot);
        this.stateValue = "done";
      }
      return reply;
    }

    switch (this.stateValue) {
      case "welcome":
        if (reply.action === "book-something") {
          if (reply.slot && this.acceptsSlot(reply.slot)) {
            this.context.proposedSlot = reply.slot;
            this.context.reason = reply.reason;
            // The patient named this time in their own message: it is their choice from the moment
            // the machine accepts it, so a name that completes it later has something to stand on
            // (2026-12-15). A time only the model proposed records nothing.
            if (this.patientNamedTime?.(message) && messageNamesClock(message, reply.slot.start_at)) {
              this.recordChoice(reply.slot, message, "named");
            }
            // If the single turn already has user name/confirmation, commit
            if (this.context.name || reply.patient_name) {
              if (reply.patient_name && !this.context.name) {
                this.context.name = reply.patient_name;
              }
              if (this.needsTimeConfirmation(message)) {
                this.stateValue = "confirming";
                return this.confirmSlotReply(reply, reply.slot);
              }
              this.recordChoice(reply.slot, message, this.choiceSource(reply.slot, message));
              await this.commit?.(this.context);
              this.didWrite = true;
              this.stateValue = "done";
              break;
            }
          }
          this.stateValue = "choosing_slot";
        }
        break;

      case "choosing_slot":
        if (reply.slot && this.acceptsSlot(reply.slot)) {
          this.context.proposedSlot = reply.slot;
          this.context.reason = reply.reason;
          if (this.patientNamedTime?.(message) && messageNamesClock(message, reply.slot.start_at)) {
            this.recordChoice(reply.slot, message, "named");
          }
          if (reply.action === "book-something" && (this.context.name || reply.patient_name)) {
            if (reply.patient_name && !this.context.name) {
              this.context.name = reply.patient_name;
            }
            if (this.needsTimeConfirmation(message)) {
              this.stateValue = "confirming";
              return this.confirmSlotReply(reply, reply.slot);
            }
            // A time the model proposes is not the patient's choice (2026-12-15): only a time they
            // named, or the one time the bot offered that they affirmed in so many words, is.
            if (!this.patientChose(reply.slot, message)) {
              this.stateValue = "confirming";
              return this.confirmSlotReply(reply, reply.slot);
            }
            this.recordChoice(reply.slot, message, this.choiceSource(reply.slot, message));
            await this.commit?.(this.context);
            this.didWrite = true;
            this.stateValue = "done";
          } else {
            this.stateValue = "collecting_details";
          }
        }
        break;

      case "collecting_details":
        // Name + phone gathered this turn (FR-04); double-confirm next (FR-05).
        if (reply.action === "book-something") {
          this.stateValue = "confirming";
        }
        // reply action: a mid-flow question is answered and we stay.
        break;

      case "confirming":
        if (REFUSAL_PATTERN.test(message)) {
          // Customer declined — back to gathering, NO write (FR-05).
          this.stateValue = "collecting_details";
        } else if (reply.action === "book-something") {
          // Explicit second confirmation received (FR-05) — commit.
          const candidateSlot = reply.slot || this.context.proposedSlot;
          if (candidateSlot && this.acceptsSlot(candidateSlot) && this.patientChose(candidateSlot, message)) {
            this.context.proposedSlot = candidateSlot;
            if (reply.patient_name && !this.context.name) {
              this.context.name = reply.patient_name;
            }
            // The patient said yes to the one time the engine was asking about: that is the choice.
            this.recordChoice(candidateSlot, message, this.choiceSource(candidateSlot, message));
            await this.commit?.(this.context);
            this.didWrite = true;
            this.stateValue = "done";
          }
        }
        // reply action: a mid-confirmation question is answered and we stay;
        // only `book-something` triggers the write — never a `reply`.
        break;

      case "escalate":
      case "done":
        if (reply.action === "book-something") {
          const candidateSlot = reply.slot || this.context.proposedSlot;
          // A finished thread does not write again on the model's say-so alone (2026-12-11 round
          // 26). The patient already has an appointment, and the model proposes a time on almost
          // every turn — including the turn where it is only offering one ("تحب أحجزلك 11:00؟").
          // Writing there gave a patient a second appointment (or moved the one they had) on a
          // question they never answered. In this state the write needs the patient's own yes, or a
          // time they stated themselves.
          const acceptedByPatient = this.patientAccepted ? this.patientAccepted(message) : true;
          if (
            candidateSlot &&
            acceptedByPatient &&
            this.acceptsSlot(candidateSlot) &&
            this.patientChose(candidateSlot, message)
          ) {
            this.context.proposedSlot = candidateSlot;
            this.context.reason = reply.reason;
            if (
              this.context.name ||
              reply.patient_name ||
              reply.reply.includes("تم حجز موعدك") ||
              reply.reply.includes("تم الحجز") ||
              reply.reply.toLowerCase().includes("appointment has been booked") ||
              reply.reply.toLowerCase().includes("confirmed your appointment") ||
              reply.reply.toLowerCase().includes("has been confirmed")
            ) {
              if (reply.patient_name && !this.context.name) {
                this.context.name = reply.patient_name;
              }
              this.recordChoice(candidateSlot, message, this.choiceSource(candidateSlot, message));
              await this.commit?.(this.context);
              this.didWrite = true;
              this.stateValue = "done";
            } else {
              this.stateValue = "collecting_details";
            }
          }
        } else if (reply.action === "reply") {
          this.stateValue = "welcome";
        }
        break;
    }

    // Failsafe: If the bot communicated a confirmed booking to the customer,
    // ensure the booking is ACTUALLY committed to the database so the dashboard never goes out of sync.
    if (
      !this.didWrite &&
      (reply.reply.includes("تم حجز موعدك") ||
        reply.reply.includes("تم الحجز بنجاح") ||
        reply.reply.includes("تم تأكيد حجزك") ||
        reply.reply.toLowerCase().includes("appointment has been booked") ||
        reply.reply.toLowerCase().includes("confirmed your appointment"))
    ) {
      const candidateSlot = reply.slot || this.context.proposedSlot;
      // The model's own sentence is not a choice (2026-12-15, final acceptance): this failsafe used
      // to write whatever slot the model claimed, which is how a time nobody picked became a
      // booking. It now only makes a booking the patient really chose true; anything else is left to
      // the engine's own reconciliation, which asks instead of writing.
      const chosenHere = this.context.chosenSlot?.start_at === candidateSlot?.start_at;
      if (candidateSlot && chosenHere && this.acceptsSlot(candidateSlot)) {
        this.context.proposedSlot = candidateSlot;
        if (reply.patient_name && !this.context.name) {
          this.context.name = reply.patient_name;
        }
        await this.commit?.(this.context);
        this.didWrite = true;
        this.stateValue = "done";
      }
    }

    // A refused slot ends the turn with the engine's own re-offer, never with the model's
    // unfulfilled promise to book. Back to picking a time so the next turn can book.
    if (this.refusedSlot) {
      const refused = this.refusedSlot;
      this.refusedSlot = null;
      const replacement = this.slotRefusal?.(refused, reply);
      if (replacement) {
        this.stateValue = "choosing_slot";
        this.lastRefusalReply = String(replacement.reply ?? "");
        return replacement;
      }
    }

    return reply;
  }

  // ── internals ────────────────────────────────────────────────────────────

  /** A slot the engine refused this turn, kept so the turn can end with a re-offer. */
  private refusedSlot: any = null;

  /**
   * Set when this turn ended with the engine refusing a slot and re-offering. server.ts reads it so
   * its "the model claimed a booking it did not write" handler does not overwrite the re-offer with
   * "someone took that time" — nobody took it, the engine refused it (2026-12-10).
   */
  lastRefusalReply: string | null = null;

  private slotRefusal?: (slot: any, reply: any) => any;

  /**
   * Every slot check goes through here so a refusal can never be silent. Refusing a proposal
   * without a replacement leaves the patient holding a time the bot suggested and no way
   * forward, which is the defect the invented-slot rule exposed (2026-12-10).
   */
  private acceptsSlot(slot: any): boolean {
    if (!this.validateSlot) return true;
    if (this.validateSlot(slot)) return true;
    this.refusedSlot = slot;
    return false;
  }

  private isFlowActive(): boolean {
    // `escalate` is recoverable: after the idle timeout the session resets to
    // welcome so a customer who escalated but later wants to book is never
    // permanently locked out (stale-recovery guard for the 2026-08-11 incident).
    return this.stateValue !== "welcome" && this.stateValue !== "done";
  }

  private isIdle(at: Date): boolean {
    return at.getTime() - this.lastInteraction.getTime() > this.staleAfterMs;
  }

  private resetFlow(): void {
    this.stateValue = "welcome";
    this.msgs = [];
    this.humanTakeover = false;
    this.context.humanTakeover = false;
  }
}
