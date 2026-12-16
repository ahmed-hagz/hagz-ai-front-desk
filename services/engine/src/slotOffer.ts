/**
 * May the engine book the time the model just proposed? (2026-12-10)
 *
 * Live: a patient was offered Saturday 12 December at 9:00, 9:30 and 10:00, agreed, and the model
 * then proposed «12:30 مساءً اليوم» — a different time on the wrong day. Revalidation could not stop
 * it, because 12:30 is a real Saturday slot, so an appointment could land at a time nobody showed
 * the patient.
 *
 * The rule, in one line: the bot may follow the patient anywhere, and may never invent a slot on
 * its own. A time the patient states is a normal booking, offered or not. A time the model proposes
 * that the patient never said and the engine never offered is refused.
 *
 * Dependency-free so it can be unit-tested without a database.
 *
 * NOT WIRED YET (2026-12-10). Wiring it into server.ts's validateSlot on its own broke two existing
 * flows — restart-survival ("a booking in progress survives a restart and still completes") and the
 * carried-day resolution ("«خليها 9 الصبح» resolves to the offered slot on the carried day") —
 * because refusing a proposal currently leaves no re-offer behind it, so a legitimate booking just
 * never completes. It needs the re-offer half before it can be switched on.
 */
export interface OfferedSlots {
  /** YYYY-MM-DD of the day the engine offered. */
  day: string;
  /** "HH:MM" times it offered, in the clinic's local wall clock. */
  times: string[];
}

export type SlotVerdict = "patient-stated" | "offered" | "invented";

export function judgeProposedSlot(input: {
  startAt: string;
  offered?: OfferedSlots | null;
  patientStatedTime: boolean;
  /**
   * The slot the engine is holding for this patient right now, while it asks which service or
   * which name (2026-12-11 round 27). The engine printed that time and kept it aside, so the
   * model re-proposing it is not an invention. Only this exact slot counts: a stale hold must not
   * open the door to a time nobody ever saw.
   */
  heldByEngine?: string | null;
}): SlotVerdict {
  if (input.patientStatedTime) return "patient-stated";
  if (input.heldByEngine && input.heldByEngine === input.startAt) return "offered";
  const offered = input.offered;
  if (!offered || !Array.isArray(offered.times) || offered.times.length === 0) {
    // Nothing was offered, so there is nothing to hold the model to; revalidation still guards
    // the grid, the clock and conflicts.
    return "offered";
  }
  const day = String(input.startAt ?? "").slice(0, 10);
  const hhmm = String(input.startAt ?? "").slice(11, 16);
  return offered.day === day && offered.times.includes(hhmm) ? "offered" : "invented";
}
