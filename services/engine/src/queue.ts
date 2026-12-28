/**
 * Queue mode (2026-12-21).
 *
 * Some clinics run on turns, not appointments: the patient takes a number and comes when his turn
 * is near. The number alone is useless to him - «مش عارف يجي الساعة كام» - so every ticket carries
 * an approximate arrival time, and that time is computed from the queue itself: how many tickets
 * are ahead of his, times the clinic's own measured service time. When the clinic's data cannot
 * support an estimate (no finished consultations yet and no configured service length) the caller
 * says so in words instead of printing a number that would be invented.
 *
 * The rules, decided rather than left to the model:
 * - one ticket per patient per day; asking again returns the same ticket, never a second number;
 * - numbers are allocated inside one BEGIN IMMEDIATE transaction and backed by a unique index on
 *   (clinic_id, day, number), so two patients at the same second cannot share one;
 * - a called number stays alive for QUEUE_CALL_ALIVE_MINUTES and is then missed; a missed ticket is
 *   dropped, not reissued, and its number is never handed out again that day;
 * - a late patient keeps his place while his ticket is still waiting; once it is missed he needs a
 *   new number at the end of the queue;
 * - tickets do not carry over: closing drops whatever is still waiting, and the next day starts at 1.
 */
import { randomUUID } from "node:crypto";
import { engineNowMs } from "@ai-front-desk/contracts";
import { dayPlan, nowNaiveInZone } from "./booking.js";
import type { Clinic } from "./db/clinic.js";
import { getDbInstance, withImmediateTransaction } from "./db.js";

export type TicketStatus = "waiting" | "called" | "in_service" | "done" | "missed" | "dropped";

/** How long a called number stays alive before it counts as missed. */
export const QUEUE_CALL_ALIVE_MINUTES = 10;

/** How many finished consultations the average needs before it is used as an estimate. */
const MIN_SAMPLES_FOR_AVERAGE = 2;

export interface QueueTicket {
  id: string;
  clinic_id: number;
  day: string;
  number: number;
  phone: string;
  name: string | null;
  status: TicketStatus;
  estimate_at: string | null;
  called_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

const OPEN_STATUSES = "('waiting','called','in_service')";

/** The clinic's local day and clock, both as plain strings. */
export function queueNow(clinic: Clinic, at: Date = new Date(engineNowMs())): { day: string; clock: string } {
  const naive = nowNaiveInZone(clinic.tz || "Africa/Cairo", at);
  return { day: naive.slice(0, 10), clock: naive.slice(11, 16) };
}

function minutesOf(clock: string): number {
  const [h, m] = clock.split(":").map((n) => Number(n));
  return h * 60 + m;
}

function clockOf(minutes: number): string {
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
}

/** Is the clinic open right now, and until when? */
export function queueOpenNow(clinic: Clinic, at: Date = new Date(engineNowMs())):
  { open: boolean; closesAt: string | null; opensAt: string | null } {
  const { day, clock } = queueNow(clinic, at);
  const plan = dayPlan(clinic, day);
  if (plan.closed) return { open: false, closesAt: null, opensAt: null };
  const now = minutesOf(clock);
  const inside = plan.intervals.find(([start, end]) => now >= minutesOf(start) && now < minutesOf(end));
  if (inside) return { open: true, closesAt: inside[1], opensAt: inside[0] };
  const later = plan.intervals.find(([start]) => minutesOf(start) > now);
  return { open: false, closesAt: null, opensAt: later ? later[0] : null };
}

/** The patient's open ticket today, whatever its state, or undefined. */
export function ticketForPhone(clinic: Clinic, phone: string, day?: string): QueueTicket | undefined {
  const d = day ?? queueNow(clinic).day;
  return getDbInstance()
    .prepare(`SELECT * FROM queue_ticket WHERE clinic_id = ? AND day = ? AND phone = ? ORDER BY number DESC LIMIT 1`)
    .get(clinic.id, d, phone) as QueueTicket | undefined;
}

/** Every ticket still in the queue, in number order. */
export function openQueue(clinic: Clinic, day?: string): QueueTicket[] {
  const d = day ?? queueNow(clinic).day;
  return getDbInstance()
    .prepare(`SELECT * FROM queue_ticket WHERE clinic_id = ? AND day = ? AND status IN ${OPEN_STATUSES} ORDER BY number ASC`)
    .all(clinic.id, d) as QueueTicket[];
}

/** Tickets ahead of this one that are still in the queue. */
export function aheadOf(ticket: QueueTicket): number {
  const row = getDbInstance()
    .prepare(`SELECT COUNT(*) AS n FROM queue_ticket WHERE clinic_id = ? AND day = ? AND status IN ${OPEN_STATUSES} AND number < ?`)
    .get(ticket.clinic_id, ticket.day, ticket.number) as { n: number };
  return row.n;
}

/**
 * The clinic's own service time, in minutes: the average of today's finished consultations once
 * there are enough of them, otherwise the slot length the clinic configured, otherwise null -
 * which means "no estimate can be given honestly".
 */
export function averageServiceMinutes(clinic: Clinic, day: string): number | null {
  const rows = getDbInstance()
    .prepare(`SELECT started_at, finished_at FROM queue_ticket
              WHERE clinic_id = ? AND day = ? AND status = 'done' AND started_at IS NOT NULL AND finished_at IS NOT NULL`)
    .all(clinic.id, day) as Array<{ started_at: string; finished_at: string }>;
  const durations = rows
    .map((r) => (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 60_000)
    .filter((m) => Number.isFinite(m) && m > 0 && m <= 240);
  if (durations.length >= MIN_SAMPLES_FOR_AVERAGE) {
    return Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
  }
  return clinic.slot_minutes && clinic.slot_minutes > 0 ? clinic.slot_minutes : null;
}

/**
 * When this ticket's turn should come, as a clinic-local HH:MM, or null when the clinic's data
 * cannot support an estimate. Never a constant: it is position ahead times the measured service
 * time, added to now, and it moves as the queue moves.
 */
export function estimateClock(clinic: Clinic, ticket: QueueTicket, at: Date = new Date(engineNowMs())): string | null {
  const average = averageServiceMinutes(clinic, ticket.day);
  if (average === null) return null;
  const ahead = aheadOf(ticket);
  const { clock, day } = queueNow(clinic, at);
  const sameDay = ticket.day === day;
  const base = sameDay ? minutesOf(clock) : minutesOf("09:00");
  return clockOf(base + ahead * average);
}

/**
 * Issue the patient's ticket for today, or return the one he already holds. The number is
 * allocated inside BEGIN IMMEDIATE and the unique index on (clinic_id, day, number) is the
 * backstop: a second allocation can never reuse it.
 */
export function issueTicket(clinic: Clinic, phone: string, name?: string | null):
  { ticket: QueueTicket; created: boolean } {
  const { day, clock } = queueNow(clinic);
  const nowIso = new Date(engineNowMs()).toISOString();
  return withImmediateTransaction(() => {
    const existing = getDbInstance()
      .prepare(`SELECT * FROM queue_ticket WHERE clinic_id = ? AND day = ? AND phone = ? AND status IN ${OPEN_STATUSES} ORDER BY number DESC LIMIT 1`)
      .get(clinic.id, day, phone) as QueueTicket | undefined;
    if (existing) return { ticket: existing, created: false };
    const last = getDbInstance()
      .prepare("SELECT MAX(number) AS n FROM queue_ticket WHERE clinic_id = ? AND day = ?")
      .get(clinic.id, day) as { n: number | null };
    const number = (last.n ?? 0) + 1;
    const ticket: QueueTicket = {
      id: randomUUID(),
      clinic_id: clinic.id,
      day,
      number,
      phone,
      name: name ?? null,
      status: "waiting",
      estimate_at: null,
      called_at: null,
      started_at: null,
      finished_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    const estimate = averageServiceMinutes(clinic, day);
    const ahead = getDbInstance()
      .prepare(`SELECT COUNT(*) AS n FROM queue_ticket WHERE clinic_id = ? AND day = ? AND status IN ${OPEN_STATUSES} AND number < ?`)
      .get(clinic.id, day, number) as { n: number };
    ticket.estimate_at = estimate === null ? null : clockOf(minutesOf(clock) + ahead.n * estimate);
    getDbInstance()
      .prepare(`INSERT INTO queue_ticket (id, clinic_id, day, number, phone, name, status, estimate_at, called_at, started_at, finished_at, created_at, updated_at)
                VALUES (@id, @clinic_id, @day, @number, @phone, @name, @status, @estimate_at, NULL, NULL, NULL, @created_at, @updated_at)`)
      .run(ticket);
    return { ticket, created: true };
  });
}

/** A called number that nobody answered inside the window becomes missed, and is not reissued. */
export function expireMissed(clinic: Clinic, day?: string, at: Date = new Date(engineNowMs())): number {
  const d = day ?? queueNow(clinic).day;
  const cutoff = new Date(at.getTime() - QUEUE_CALL_ALIVE_MINUTES * 60_000).toISOString();
  const info = getDbInstance()
    .prepare(`UPDATE queue_ticket SET status = 'missed', updated_at = ?
              WHERE clinic_id = ? AND day = ? AND status = 'called' AND called_at IS NOT NULL AND called_at <= ?`)
    .run(new Date(at.getTime()).toISOString(), clinic.id, d, cutoff);
  return info.changes;
}

/** Staff call the next waiting number; a missed turn is retired first so it cannot be called twice. */
export function callNext(clinic: Clinic, day?: string): QueueTicket | null {
  const d = day ?? queueNow(clinic).day;
  expireMissed(clinic, d);
  const nowIso = new Date(engineNowMs()).toISOString();
  return withImmediateTransaction(() => {
    const next = getDbInstance()
      .prepare("SELECT * FROM queue_ticket WHERE clinic_id = ? AND day = ? AND status = 'waiting' ORDER BY number ASC LIMIT 1")
      .get(clinic.id, d) as QueueTicket | undefined;
    if (!next) return null;
    getDbInstance()
      .prepare("UPDATE queue_ticket SET status = 'called', called_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting'")
      .run(nowIso, nowIso, next.id);
    return { ...next, status: "called" as TicketStatus, called_at: nowIso, updated_at: nowIso };
  });
}

const ALLOWED: Record<TicketStatus, TicketStatus[]> = {
  waiting: ["called", "in_service", "done", "missed", "dropped"],
  called: ["in_service", "done", "missed", "dropped"],
  in_service: ["done", "dropped"],
  done: [],
  missed: [],
  dropped: [],
};

/** Staff advance or drop one ticket. Only forward moves are accepted. */
export function setTicketStatus(clinic: Clinic, ticketId: string, status: TicketStatus): QueueTicket | null {
  const row = getDbInstance()
    .prepare("SELECT * FROM queue_ticket WHERE id = ? AND clinic_id = ?")
    .get(ticketId, clinic.id) as QueueTicket | undefined;
  if (!row) return null;
  if (!ALLOWED[row.status].includes(status)) return null;
  const nowIso = new Date(engineNowMs()).toISOString();
  const started = status === "in_service" ? (row.started_at ?? nowIso) : row.started_at;
  const finished = status === "done" ? nowIso : row.finished_at;
  getDbInstance()
    .prepare("UPDATE queue_ticket SET status = ?, started_at = ?, finished_at = ?, updated_at = ? WHERE id = ? AND clinic_id = ?")
    .run(status, started, finished, nowIso, ticketId, clinic.id);
  return { ...row, status, started_at: started, finished_at: finished, updated_at: nowIso };
}

/** Closing drops whatever is still waiting: tickets never carry into the next day. */
export function closeQueue(clinic: Clinic, day?: string): number {
  const d = day ?? queueNow(clinic).day;
  const nowIso = new Date(engineNowMs()).toISOString();
  const info = getDbInstance()
    .prepare(`UPDATE queue_ticket SET status = 'dropped', updated_at = ?
              WHERE clinic_id = ? AND day = ? AND status IN ('waiting','called')`)
    .run(nowIso, clinic.id, d);
  return info.changes;
}
