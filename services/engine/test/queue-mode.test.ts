/**
 * Queue mode (2026-12-21). Some clinics run on turns, not appointments: the patient takes a number
 * and is told roughly when to come. These tests hold the promises the build made:
 * - two patients at the same moment never share a number, and the database refuses a duplicate;
 * - a ticket is one per patient per day, and asking again returns the same number;
 * - the approximate time comes from the queue (position ahead × the clinic's own measured service
 *   time), so a test fails if it is ever a constant;
 * - closing time, a missed turn and a late arrival behave as decided;
 * - a queue clinic and an appointment clinic in one database never see each other's mode.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-queue-"));
process.env.DB_PATH = path.join(work, "q.db");

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import type { Clinic } from "../src/db/clinic.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import { runModelFirstTurn } from "../src/modelTurn.js";
import {
  QUEUE_CALL_ALIVE_MINUTES, aheadOf, callNext, closeQueue, estimateClock, expireMissed,
  issueTicket, openQueue, setTicketStatus, ticketForPhone,
} from "../src/queue.js";

let queueClinic: Clinic;
let appointmentClinic: Clinic;

const hours: Record<string, string[][]> = {};
for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) hours[day] = [["09:00", "21:00"]];

before(() => {
  getDbInstance();
  queueClinic = createClinic({
    name: "عيادة الطابور", address: "شارع 1", phone: "+201000000801",
    working_hours: hours, slot_minutes: 15, tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }],
  } as never) as Clinic;
  getDbInstance().prepare("UPDATE clinic SET queue_mode = 1 WHERE id = ?").run(queueClinic.id);
  queueClinic = { ...queueClinic, queue_mode: 1 };
  appointmentClinic = createClinic({
    name: "عيادة المواعيد", address: "شارع 2", phone: "+201000000802",
    working_hours: hours, slot_minutes: 20, tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }],
  } as never) as Clinic;
});

after(() => rmSync(work, { recursive: true, force: true }));

beforeEach(() => {
  // 10:00 clinic-local on a Sunday, inside opening hours.
  setEngineNow(new Date("2026-12-20T08:00:00Z"));
  getDbInstance().prepare("DELETE FROM queue_ticket WHERE clinic_id IN (?, ?)").run(queueClinic.id, appointmentClinic.id);
});

const say = async (clinic: Clinic, phone: string, text: string) =>
  runModelFirstTurn(clinic, phone, text, [], { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });

test("two patients at the same moment never share a number", () => {
  const a = issueTicket(queueClinic, "201001700001");
  const b = issueTicket(queueClinic, "201001700002");
  assert.equal(a.ticket.number, 1);
  assert.equal(b.ticket.number, 2);
  assert.notEqual(a.ticket.number, b.ticket.number);
  // The database itself refuses a duplicate, so the promise does not rest on the counter query.
  assert.throws(() => getDbInstance().prepare(
    "INSERT INTO queue_ticket (id, clinic_id, day, number, phone, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)",
  ).run("dup", queueClinic.id, a.ticket.day, a.ticket.number, "201001700003", new Date().toISOString(), new Date().toISOString()));
});

test("one ticket per patient per day: asking again returns the same number", () => {
  const first = issueTicket(queueClinic, "201001700004");
  const again = issueTicket(queueClinic, "201001700004");
  assert.equal(again.created, false);
  assert.equal(again.ticket.number, first.ticket.number);
  assert.equal(ticketForPhone(queueClinic, "201001700004")?.number, first.ticket.number);
});

test("the approximate time comes from the queue, not from a constant", () => {
  const first = issueTicket(queueClinic, "201001700005").ticket;
  const second = issueTicket(queueClinic, "201001700006").ticket;
  const third = issueTicket(queueClinic, "201001700007").ticket;
  // slot_minutes = 15 is the clinic's own service length until it has finished consultations.
  assert.equal(estimateClock(queueClinic, first), "10:00");
  assert.equal(estimateClock(queueClinic, second), "10:15");
  assert.equal(estimateClock(queueClinic, third), "10:30");
  assert.equal(aheadOf(third), 2);
  // A measured service time replaces the configured one once two consultations have finished.
  const now = new Date("2026-12-20T08:05:00Z");
  setTicketStatus(queueClinic, first.id, "in_service");
  setTicketStatus(queueClinic, first.id, "done");
  getDbInstance().prepare("UPDATE queue_ticket SET started_at = ?, finished_at = ? WHERE id = ?")
    .run(new Date(now.getTime() - 60 * 60_000).toISOString(), now.toISOString(), first.id);
  setTicketStatus(queueClinic, second.id, "in_service");
  setTicketStatus(queueClinic, second.id, "done");
  getDbInstance().prepare("UPDATE queue_ticket SET started_at = ?, finished_at = ? WHERE id = ?")
    .run(new Date(now.getTime() - 30 * 60_000).toISOString(), now.toISOString(), second.id);
  const fourth = issueTicket(queueClinic, "201001700008").ticket;
  // 45 measured minutes per patient, so the new ticket's hour differs from the configured 15.
  assert.equal(estimateClock(queueClinic, fourth), "10:45");
});

test("a called number stays alive for the window, then counts as missed and is not reissued", () => {
  const t = issueTicket(queueClinic, "201001700009").ticket;
  const called = callNext(queueClinic);
  assert.equal(called?.number, t.number);
  // Inside the window the patient still holds his place.
  setEngineNow(new Date("2026-12-20T08:05:00Z"));
  assert.equal(expireMissed(queueClinic), 0);
  assert.equal(ticketForPhone(queueClinic, "201001700009")?.status, "called");
  // Past it, the turn is missed.
  setEngineNow(new Date(`2026-12-20T08:${String(5 + QUEUE_CALL_ALIVE_MINUTES + 1).padStart(2, "0")}:00Z`));
  assert.equal(expireMissed(queueClinic), 1);
  assert.equal(ticketForPhone(queueClinic, "201001700009")?.status, "missed");
  // A missed patient who comes back needs a new number at the end of the queue, never the old one.
  const back = issueTicket(queueClinic, "201001700009");
  assert.equal(back.created, true);
  assert.equal(back.ticket.number, 2);
});

test("a late patient keeps his place while he is still waiting", () => {
  const first = issueTicket(queueClinic, "201001700010").ticket;
  issueTicket(queueClinic, "201001700011");
  setEngineNow(new Date("2026-12-20T09:30:00Z"));
  const still = ticketForPhone(queueClinic, "201001700010");
  assert.equal(still?.number, first.number);
  assert.equal(still?.status, "waiting");
  assert.equal(aheadOf(still as typeof first), 0);
});

test("closing time: no number is issued outside hours, and closing drops what is waiting", async () => {
  setEngineNow(new Date("2026-12-20T21:30:00Z")); // 23:30 clinic-local, closed at 21:00
  const closed = await say(queueClinic, "201001700012", "عايز أجي");
  assert.match(closed.reply, /بتفتح|مقفولة/, closed.reply);
  assert.equal(ticketForPhone(queueClinic, "201001700012"), undefined);
  // Inside hours a ticket exists; at close it is dropped, never carried to tomorrow.
  setEngineNow(new Date("2026-12-20T08:00:00Z"));
  issueTicket(queueClinic, "201001700013");
  assert.equal(closeQueue(queueClinic), 1);
  assert.equal(openQueue(queueClinic).length, 0);
});

test("the patient gets a number and an approximate time, and can ask his position later", async () => {
  const first = await say(queueClinic, "201001700014", "عايز أجي");
  assert.match(first.reply, /حضرتك رقم 1/, first.reply);
  assert.match(first.reply, /10:00/, first.reply);
  await say(queueClinic, "201001700015", "عايز أجي");
  const second = await say(queueClinic, "201001700015", "فاضل كام؟");
  assert.match(second.reply, /حضرتك رقم 2/, second.reply);
  assert.match(second.reply, /فاضل قبلك 1/, second.reply);
  assert.match(second.reply, /10:15/, second.reply);
  // A queue clinic never answers with a slot list or a read-back.
  assert.doesNotMatch(second.reply, /أقرب مواعيد فاضية|تحب أحجز/);
});

test("a queue clinic and an appointment clinic never see each other's mode", async () => {
  const queued = await say(queueClinic, "201001700016", "عايز أجي");
  assert.match(queued.reply, /حضرتك رقم 1/);
  const booked = await say(appointmentClinic, "201001700016", "عايز أجي");
  assert.doesNotMatch(booked.reply, /حضرتك رقم/);
  assert.equal(ticketForPhone(appointmentClinic, "201001700016"), undefined);
  assert.equal(openQueue(appointmentClinic).length, 0);
});

test("the staff panel shows the queue in number order with the clinic's own average", async () => {
  issueTicket(queueClinic, "201001700020");
  issueTicket(queueClinic, "201001700021");
  const { renderDashboardHtml } = await import("../src/dashboard.js");
  const html = renderDashboardHtml(queueClinic, [], { appointmentsToday: 0 } as never);
  assert.match(html, /الطابور النهاردة|Today's queue/, "the queue card is missing for a queue clinic");
  assert.match(html, /نادي اللي بعده|Call next/);
  assert.match(html, /\/api\/portal\/queue/);
  // An appointment clinic never renders it.
  const other = renderDashboardHtml(appointmentClinic, [], { appointmentsToday: 0 } as never);
  assert.doesNotMatch(other, /الطابور النهاردة|Today's queue/);
});
