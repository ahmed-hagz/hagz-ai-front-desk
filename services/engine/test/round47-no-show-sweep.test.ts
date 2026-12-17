/**
 * A patient who ghosts is marked no-show without anyone touching the bot (2026-12-13).
 *
 * The only writer of a no-show used to be the patient's own message, so an appointment that ended
 * with nobody attending stayed `confirmed` and the clinic's day list showed the patient coming.
 * The sweep is lazy (inbound message + dashboard read), idempotent, and only touches
 * confirmed + scheduled rows whose end_at is past a grace window = the appointment's own length,
 * floored at 30 minutes.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r47-"));
process.env.DB_PATH = path.join(work, "r47.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import {
  createAppointment,
  sweepOverdueAppointments,
  updateAppointmentAttendance,
  cancelAppointmentById,
} from "../src/db/appointment.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["00:00", "23:59"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: "other", confidence: 0.9, action: "reply", reply: "تمام.", slot: null }) } }],
        }),
      );
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
}

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة المواعيد",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234555",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: Array.from({ length: 9 }, (_, i) => ({ id: `d${i + 1}`, name: `د. سامي ${i + 1}`, specialty: "أسنان" })),
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
});

after(() => {
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

/** Clinic-local naive wall clock, the shape start_at/end_at are stored in. */
function local(minutesAgo: number): string {
  const d = new Date(Date.now() - minutesAgo * 60_000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${g("year")}-${g("month")}-${g("day")}T${g("hour") === "24" ? "00" : g("hour")}:${g("minute")}:${g("second")}`;
}

let doctorSeq = 0;
function book(phone: string, endedMinutesAgo: number, lengthMinutes: number) {
  // Each booking gets its own doctor so the times can overlap without a slot conflict.
  doctorSeq += 1;
  const doctor_id = `d${doctorSeq}`;
  return createAppointment({
    clinic_id: clinic.id,
    doctor_id,
    doctor_name: `د. سامي ${doctorSeq}`,
    phone,
    name: `مريض ${phone.slice(-3)}`,
    start_at: local(endedMinutesAgo + lengthMinutes),
    end_at: local(endedMinutesAgo),
    status: "confirmed",
    source: "whatsapp",
  } as any);
}

function attendanceOf(id: string): string | null {
  const row = getDbInstance().prepare(`SELECT attendance_status FROM appointment WHERE id = ?`).get(id) as
    | { attendance_status: string | null }
    | undefined;
  return row?.attendance_status ?? null;
}

function auditRows(id: string) {
  return getDbInstance()
    .prepare(`SELECT action, event_source, detail FROM audit_log WHERE appointment_id = ? ORDER BY at`)
    .all(id) as { action: string; event_source: string; detail: string }[];
}

function noShowNotifications(phone: string) {
  return listNotifications(clinic.id, { limit: 500 }).filter(
    (n) => n.kind === "no_show_notice" && (n as any).phone === phone,
  );
}

test("a booking that ended 40 minutes ago is marked no-show once, even when the sweep runs twice", () => {
  const appt = book("20100070001", 40, 30);
  const before = noShowNotifications("20100070001").length;
  assert.equal(attendanceOf(appt.id), "scheduled");

  const first = sweepOverdueAppointments(clinic.id);
  assert.ok(first.some((a) => a.id === appt.id), "the ghost was not marked");
  assert.equal(attendanceOf(appt.id), "no_show");

  const second = sweepOverdueAppointments(clinic.id);
  assert.ok(!second.some((a) => a.id === appt.id), "a second sweep marked the same booking again");
  assert.equal(auditRows(appt.id).filter((r) => r.action === "no_show").length, 1, "duplicate audit rows");
  assert.equal(noShowNotifications("20100070001").length - before, 1, "duplicate clinic notifications");
});

test("the mark reaches the clinic as a notification with the reason on it", () => {
  const appt = book("20100070002", 45, 30);
  sweepOverdueAppointments(clinic.id);
  const notes = noShowNotifications("20100070002");
  assert.equal(notes.length, 1, `expected one no-show notification, got ${notes.length}`);
  assert.match(JSON.stringify((notes[0] as any).detail ?? {}), /no_show_sweep/);
  const audit = auditRows(appt.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "no_show");
  assert.match(audit[0].detail, /no_show_sweep/);
});

test("a booking the clinic already marked attended stays attended", () => {
  const appt = book("20100070003", 40, 30);
  updateAppointmentAttendance(appt.id, "arrived");
  sweepOverdueAppointments(clinic.id);
  assert.equal(attendanceOf(appt.id), "arrived", "the sweep overwrote a patient the clinic had seen");
});

test("a booking still inside its grace window is untouched", () => {
  // 30-minute appointment that ended 10 minutes ago: the patient may still be in the chair.
  const inside = book("20100070004", 10, 30);
  // A long appointment gets its own length as the window: 60 minutes, ended 40 minutes ago.
  const longOne = book("20100070005", 40, 60);
  sweepOverdueAppointments(clinic.id);
  assert.equal(attendanceOf(inside.id), "scheduled", "marked a patient who may still be there");
  assert.equal(attendanceOf(longOne.id), "scheduled", "ignored the appointment's own length as the window");
});

test("the 30-minute floor holds for a short appointment", () => {
  // A 15-minute appointment that ended 20 minutes ago is inside the floor, not a ghost.
  const short = book("20100070006", 20, 15);
  sweepOverdueAppointments(clinic.id);
  assert.equal(attendanceOf(short.id), "scheduled", "a 15-minute appointment was marked after 20 minutes");
});

test("a cancelled booking is untouched", () => {
  const appt = book("20100070007", 40, 30);
  cancelAppointmentById(appt.id);
  sweepOverdueAppointments(clinic.id);
  assert.equal(attendanceOf(appt.id), "scheduled", "the sweep marked a cancelled booking");
});

test("an inbound message from anyone sweeps the clinic's day", async () => {
  const appt = book("20100070008", 40, 30);
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: {
        clinic_id: clinic.id,
        phone: "20100070099",
        msgText: "السلام عليكم",
        isMedia: false,
        kind: "text",
        ts: new Date().toISOString(),
      },
    });
  assert.equal(res.status, 200);
  assert.equal(attendanceOf(appt.id), "no_show", "the inbound path did not run the sweep");
});
