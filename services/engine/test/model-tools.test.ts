/**
 * The tools the model may call (2026-12-18, model-first plan section 2).
 *
 * These are the contract between the model's understanding and the clinic's facts. Every case here
 * is deterministic: no model, no network, a frozen clock. What is being proved is that the model can
 * only learn a fact by asking, can only change a booking through a tool, and that every refusal
 * carries a reason a receptionist could say out loud plus the nearest free times.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-tools-"));
process.env.DB_PATH = path.join(work, "tools.db");

import { getDbInstance } from "../src/db.js";
import { createClinic, upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { listNotifications } from "../src/db/notification.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import {
  checkAvailability,
  checkTime,
  clinicProfile,
  runClinicTool,
  CLINIC_TOOLS,
  type ToolContext,
} from "../src/modelTools.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
let clinic: Clinic;
let ctx: ToolContext;
const phone = "201001620001";

before(() => {
  // Tuesday 15 December 2026, 09:00 Cairo: inside opening hours, so "today" has bookable slots.
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  getDbInstance();
  const hours: Record<string, string[][]> = {};
  for (const day of DAYS) hours[day] = [["09:00", "21:00"]];
  clinic = upsertClinic({
    name: "عيادة الأدوات",
    address: "5 شارع الاختبار، القاهرة",
    phone: "+201000000999",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سلمى", specialty: "باطنة" }],
    services: [{ name: "كشف عام", price: 250 }, { name: "أشعة", price: null }],
    price_list: [{ service: "كشف عام", price: 250, currency: "EGP" }],
  } as never) as Clinic;
  ctx = { clinicId: clinic.id, phone, turnId: "turn-1" };
});

after(() => rmSync(work, { recursive: true, force: true }));

test("the profile marks an empty field as not recorded instead of leaving it out", () => {
  const profile = clinicProfile(clinic);
  assert.equal(profile.name, "عيادة الأدوات");
  assert.equal(profile.address, "5 شارع الاختبار، القاهرة");
  assert.deepEqual(profile.hours["الثلاثاء"], ["09:00-21:00"]);
  assert.equal(profile.doctors[0].name, "د. سلمى");
  assert.equal(profile.doctors[0].specialty, "باطنة");
  const consult = profile.services.find((s) => s.name === "كشف عام");
  assert.equal(consult?.price, "250");
  // A service with no recorded price is not zero and not a guess.
  const xray = profile.services.find((s) => s.name === "أشعة");
  assert.equal(xray?.price, "not_recorded");
  assert.equal(xray?.currency, "not_recorded");
});

test("the profile says not_recorded when the clinic never filled the field", () => {
  const bare = createClinic({
    name: "عيادة فاضية",
    address: "",
    phone: "",
    working_hours: {},
    slot_minutes: 20,
    tz: "Africa/Cairo",
  } as never) as Clinic;
  const profile = clinicProfile(bare);
  assert.equal(profile.address, "not_recorded");
  assert.equal(profile.phone, "not_recorded");
  assert.deepEqual(profile.doctors, []);
  assert.deepEqual(profile.services, []);
});

test("check_time answers free for a real slot and never returns a slot list as truth", () => {
  const result = checkTime(clinic, "2026-12-15", "10:00", null, "t-1");
  assert.equal(result.ok, true);
  assert.equal(result.status, "free");
  assert.deepEqual(result.nearest, []);
});

test("check_time refuses with a reason and the nearest free times", () => {
  // Outside the clinic's hours.
  const early = checkTime(clinic, "2026-12-16", "07:00", null, "t-1");
  assert.equal(early.ok, false);
  assert.equal(early.status, "outside_hours");
  assert.ok(early.nearest.length > 0, "a refusal always offers the nearest free times");
  assert.ok(early.nearest.length <= 3);
  assert.ok(early.nearest[0].day >= "2026-12-15");

  // A minute that is not on the clinic's grid.
  const offGrid = checkTime(clinic, "2026-12-15", "10:07", null, "t-1");
  assert.equal(offGrid.status, "off_grid");

  // A day already gone, and a day past the booking horizon.
  assert.equal(checkTime(clinic, "2026-12-14", "10:00", null, "t-1").status, "past");
  const horizon = createClinic({
    name: "عيادة أفق",
    address: "x",
    phone: "1",
    working_hours: { tue: [["09:00", "21:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    booking_horizon_days: 3,
  } as never) as Clinic;
  assert.equal(checkTime(horizon, "2026-12-25", "10:00", null, "t-1").status, "beyond_horizon");
});

test("check_time says closed_day on a day the clinic is shut", () => {
  const closed = createClinic({
    name: "عيادة مقفولة",
    address: "x",
    phone: "1",
    working_hours: { tue: [["09:00", "21:00"]], wed: [] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
  } as never) as Clinic;
  const result = checkTime(closed, "2026-12-16", "10:00", null, "t-1");
  assert.equal(result.ok, false);
  assert.equal(result.status, "closed_day");
});

test("a time already booked is taken, not free", () => {
  createAppointment({
    clinic_id: clinic.id,
    phone: "201001620099",
    name: "مريض أول",
    start_at: "2026-12-15T11:00:00",
    end_at: "2026-12-15T11:30:00",
    status: "confirmed",
  });
  const result = checkTime(clinic, "2026-12-15", "11:00", null, "t-1");
  assert.equal(result.ok, false);
  assert.equal(result.status, "taken");
  assert.ok(result.nearest.every((slot) => slot.time !== "11:00"));
});

test("check_availability covers a window and refuses one longer than seven days", () => {
  const week = checkAvailability(clinic, "2026-12-15", "2026-12-17");
  assert.equal(week.ok, true);
  if (week.ok) {
    assert.equal(week.days.length, 3);
    assert.ok(week.days.every((day) => day.open));
    assert.ok(week.days[0].slots.length > 0);
  }
  const tooLong = checkAvailability(clinic, "2026-12-15", "2026-12-25");
  assert.equal(tooLong.ok, false);
});

test("book_appointment writes the row and returns its id", () => {
  const result = runClinicTool("book_appointment", { day: "2026-12-15", time: "12:00", name: "سارة" }, ctx) as {
    ok: boolean;
    appointment_id?: string;
  };
  assert.equal(result.ok, true);
  assert.ok(result.appointment_id);
  const stored = getActiveAppointmentByPhone(phone, clinic.id);
  assert.ok(stored, "the booking is in the table, not only in the reply");
  assert.equal(stored?.start_at, "2026-12-15T12:00:00");
  assert.equal(stored?.name, "سارة");
});

test("a second booking of the same slot is refused, and no second row exists", () => {
  const again = runClinicTool("book_appointment", { day: "2026-12-15", time: "12:00", name: "أحمد" }, { clinicId: clinic.id, phone: "201001620002", turnId: "turn-2" }) as {
    ok: boolean;
    reason?: string;
  };
  assert.equal(again.ok, false);
  assert.equal(again.reason, "taken");
  assert.equal(getActiveAppointmentByPhone("201001620002", clinic.id), null);
});

test("a booking with no name is refused rather than written as a blank patient", () => {
  const result = runClinicTool("book_appointment", { day: "2026-12-15", time: "13:00", name: "   " }, { clinicId: clinic.id, phone: "201001620003", turnId: "turn-3" }) as {
    ok: boolean;
    reason?: string;
  };
  assert.equal(result.ok, false);
  assert.equal(result.reason, "not_recorded");
  assert.equal(getActiveAppointmentByPhone("201001620003", clinic.id), null);
});

test("reschedule moves the same appointment and refuses a taken slot", () => {
  const active = getActiveAppointmentByPhone(phone, clinic.id)!;
  const moved = runClinicTool(
    "reschedule_appointment",
    { appointment_id: active.id, day: "2026-12-15", time: "14:00" },
    ctx,
  ) as { ok: boolean; appointment_id?: string };
  assert.equal(moved.ok, true);
  const after = getActiveAppointmentByPhone(phone, clinic.id)!;
  assert.equal(after.id, active.id);
  assert.equal(after.start_at, "2026-12-15T14:00:00");
  // 11:00 is taken by the first patient.
  const refused = runClinicTool(
    "reschedule_appointment",
    { appointment_id: active.id, day: "2026-12-15", time: "11:00" },
    ctx,
  ) as { ok: boolean; reason?: string };
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "taken");
});

test("cancel removes the appointment and a second cancel says not_found", () => {
  const active = getActiveAppointmentByPhone(phone, clinic.id)!;
  const first = runClinicTool("cancel_appointment", { appointment_id: active.id }, ctx) as { ok: boolean };
  assert.equal(first.ok, true);
  assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  const second = runClinicTool("cancel_appointment", { appointment_id: active.id }, ctx) as {
    ok: boolean;
    reason?: string;
  };
  assert.equal(second.ok, false);
  assert.equal(second.reason, "not_found");
});

test("escalate_to_staff writes a row the clinic team can see", () => {
  const db = getDbInstance();
  const before = (db.prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinic.id) as { n: number }).n;
  const result = runClinicTool(
    "escalate_to_staff",
    { reason: "not_recorded", what_the_patient_asked: "فيه باركنج؟" },
    ctx,
  ) as { ok: boolean; notification_id: number | null };
  assert.equal(result.ok, true);
  const after = (db.prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinic.id) as { n: number }).n;
  assert.equal(after, before + 1);
  const row = db
    .prepare("SELECT message, detail FROM notification WHERE clinic_id = ? ORDER BY id DESC LIMIT 1")
    .get(clinic.id) as { message: string; detail: string };
  assert.equal(row.message, "فيه باركنج؟");
  assert.match(row.detail, /model_tool/);
});

test("an unknown tool is refused, not ignored", () => {
  const result = runClinicTool("delete_everything", {}, ctx) as { ok: boolean; reason?: string };
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unknown_tool");
});

test("the schemas the model is given name every tool and describe the two different negatives", () => {
  const names = CLINIC_TOOLS.map((tool) => tool.function.name);
  assert.deepEqual(names, [
    "get_clinic_profile",
    "check_time",
    "check_availability",
    "book_appointment",
    "cancel_appointment",
    "reschedule_appointment",
    "escalate_to_staff",
  ]);
  const profile = CLINIC_TOOLS.find((tool) => tool.function.name === "get_clinic_profile")!;
  assert.match(profile.function.description, /not_recorded/);
  const check = CLINIC_TOOLS.find((tool) => tool.function.name === "check_time")!;
  for (const reason of ["closed_day", "outside_hours", "off_grid", "taken", "past", "beyond_horizon"]) {
    assert.match(check.function.description, new RegExp(reason));
  }
});

test("a doctor the clinic does not have is refused, and no row is written naming them", () => {
  const stranger = "د. مجهول";
  const check = checkTime(clinic, "2026-12-16", "10:00", stranger, "turn-x");
  assert.equal(check.ok, false);
  assert.equal(check.status, "unknown_doctor");
  assert.equal(check.doctor, null, "the raw doctor string never comes back in a result");

  const booked = runClinicTool(
    "book_appointment",
    { day: "2026-12-16", time: "10:00", name: "هدى", doctor: stranger },
    { clinicId: clinic.id, phone: "201001620010", turnId: "turn-x" },
  ) as { ok: boolean; reason?: string };
  assert.equal(booked.ok, false);
  assert.equal(booked.reason, "unknown_doctor");
  assert.equal(getActiveAppointmentByPhone("201001620010", clinic.id), null);
  const named = getDbInstance().prepare("SELECT COUNT(*) AS n FROM appointment WHERE doctor_name = ?").get(stranger) as { n: number };
  assert.equal(named.n, 0, "no appointment anywhere names a doctor who does not exist");
});

test("two bookings of the same slot in one turn: exactly one wins", async () => {
  const [first, second] = await Promise.all([
    Promise.resolve().then(() =>
      runClinicTool("book_appointment", { day: "2026-12-17", time: "10:00", name: "أ" }, { clinicId: clinic.id, phone: "201001620021", turnId: "t-a" }),
    ),
    Promise.resolve().then(() =>
      runClinicTool("book_appointment", { day: "2026-12-17", time: "10:00", name: "ب" }, { clinicId: clinic.id, phone: "201001620022", turnId: "t-b" }),
    ),
  ]);
  const wins = [first, second].filter((result) => (result as { ok: boolean }).ok).length;
  assert.equal(wins, 1, "one slot, one booking, whoever asked second is refused");
  const rows = getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM appointment WHERE start_at = ? AND status = 'confirmed'")
    .get("2026-12-17T10:00:00") as { n: number };
  assert.equal(rows.n, 1);
});

test("two cancels of the same appointment: exactly one confirms", () => {
  const booked = runClinicTool("book_appointment", { day: "2026-12-17", time: "12:00", name: "س" }, { clinicId: clinic.id, phone: "201001620030", turnId: "t-c" }) as { ok: boolean; appointment_id?: string };
  assert.equal(booked.ok, true);
  const id = booked.appointment_id!;
  const first = runClinicTool("cancel_appointment", { appointment_id: id }, { clinicId: clinic.id, phone: "201001620030", turnId: "t-d" }) as { ok: boolean };
  const second = runClinicTool("cancel_appointment", { appointment_id: id }, { clinicId: clinic.id, phone: "201001620030", turnId: "t-e" }) as { ok: boolean };
  assert.equal(first.ok, true);
  assert.equal(second.ok, false, "the second cancel is not confirmed");
});

test("beyond_horizon says there is nowhere to send the patient, instead of an empty list", () => {
  const short = createClinic({
    name: "عيادة أفق قصير",
    address: "x",
    phone: "1",
    working_hours: { tue: [["09:00", "21:00"]], wed: [["09:00", "21:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    booking_horizon_days: 1,
  } as never) as Clinic;
  const result = checkTime(short, "2026-12-30", "10:00", null, "t-1");
  assert.equal(result.ok, false);
  assert.equal(result.status, "beyond_horizon");
  assert.equal(result.has_nearest, false);
  assert.equal(result.nearest.length, 0);
  assert.match(String(result.nearest_note), /horizon/);
  // And a search inside the horizon still finds the real slots.
  const inside = checkTime(short, "2026-12-16", "10:00", null, "t-1");
  assert.equal(inside.ok, true);
});

test("a price of zero is not a free service", () => {
  const zero = createClinic({
    name: "عيادة صفر",
    address: "x",
    phone: "1",
    working_hours: { tue: [["09:00", "21:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "متابعة", price: 0 }],
    price_list: [{ service: "متابعة", price: 0, currency: "EGP" }],
  } as never) as Clinic;
  const profile = clinicProfile(zero);
  const follow = profile.services.find((service) => service.name === "متابعة");
  assert.equal(follow?.price, "not_recorded");
});

test("every tool result carries the turn it belongs to", () => {
  const booked = runClinicTool("book_appointment", { day: "2026-12-17", time: "13:00", name: "ن" }, { clinicId: clinic.id, phone: "201001620040", turnId: "turn-abc" }) as { turn_id?: string };
  assert.equal(booked.turn_id, "turn-abc");
  const checked = checkTime(clinic, "2026-12-17", "14:00", null, "turn-abc") as { turn_id?: string };
  assert.equal(checked.turn_id, "turn-abc");
  const escalated = runClinicTool("escalate_to_staff", { reason: "not_recorded", what_the_patient_asked: "سؤال" }, { clinicId: clinic.id, phone: "201001620040", turnId: "turn-abc" }) as { turn_id?: string };
  assert.equal(escalated.turn_id, "turn-abc");
});

test("an escalation reaches the clinic team and is not written twice in one turn", () => {
  const fresh = createClinic({
    name: "عيادة تنبيهات",
    address: "x",
    phone: "1",
    working_hours: { tue: [["09:00", "21:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
  } as never) as Clinic;
  const local = { clinicId: fresh.id, phone: "201001620050", turnId: "turn-esc" };
  const first = runClinicTool("escalate_to_staff", { reason: "not_recorded", what_the_patient_asked: "فيه واي فاي؟" }, local) as {
    notification_id: number | null;
    deduped: boolean;
  };
  const second = runClinicTool("escalate_to_staff", { reason: "not_recorded", what_the_patient_asked: "فيه واي فاي؟" }, local) as {
    notification_id: number | null;
    deduped: boolean;
  };
  assert.equal(first.deduped, false);
  assert.equal(second.deduped, true);
  assert.equal(second.notification_id, first.notification_id);
  // The row is on the surface the clinic team actually reads.
  const queue = listNotifications(fresh.id);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].message, "فيه واي فاي؟");
});


test("the booking tool refuses acknowledgements without writing a patient name or holding the slot", () => {
  const own = { clinicId: clinic.id, phone: "201001629995", turnId: "name-turn" };
  const args = { day: "2026-12-17", time: "15:00" };
  for (const name of ["تمام", "أيوه", "okay"]) {
    const rejected = runClinicTool("book_appointment", { ...args, name }, own) as Record<string, unknown>;
    assert.equal(rejected.ok, false, name);
    assert.equal(rejected.reason, "invalid_name", name);
    assert.equal(rejected.appointment_id, undefined);
    assert.equal(getActiveAppointmentByPhone(own.phone, clinic.id), null);
  }
  const accepted = runClinicTool("book_appointment", { ...args, name: "تمام الدين" }, own) as Record<string, unknown>;
  assert.equal(accepted.ok, true);
  assert.equal(getActiveAppointmentByPhone(own.phone, clinic.id)?.name, "تمام الدين");
});


for (const [index, name] of ["تمام تمام", "أيوه احجزه برضه", "yes yes", "Yes, please book it"].entries()) {
  test(`booking-chat name ${index + 1} does not write an appointment`, () => {
    const own = { clinicId: clinic.id, phone: `20100162998${index}`, turnId: `chat-name-${index}` };
    const outcome = runClinicTool("book_appointment", { day: "2026-12-17", time: `1${6 + index}:00`, name }, own) as Record<string, unknown>;
    assert.equal(outcome.reason, "invalid_name", name);
    assert.equal(outcome.appointment_id, undefined);
    assert.equal(getActiveAppointmentByPhone(own.phone, clinic.id), null);
  });
}

for (const [index, name] of ["نور", "بسمة", "حاضر محمد", "محمد تمام"].entries()) {
  test(`real name ${index + 1} still books`, () => {
    const own = { clinicId: clinic.id, phone: `20100162997${index}`, turnId: `real-name-${index}` };
    const outcome = runClinicTool("book_appointment", { day: "2026-12-18", time: `1${index + 2}:00`, name }, own) as Record<string, unknown>;
    assert.equal(outcome.ok, true, name);
    assert.equal(getActiveAppointmentByPhone(own.phone, clinic.id)?.name, name);
  });
}


test("17:30 off the 20-minute grid returns the closest times, not noon", () => {
  const afternoon = createClinic({ name: "Afternoon clinic", address: "x", phone: "1", tz: "Africa/Cairo",
    working_hours: { thu: [["12:00", "20:00"]] }, slot_minutes: 20 } as never);
  const checked = checkTime(afternoon, "2026-12-17", "17:30", null, "nearest-requested-time");
  assert.equal(checked.status, "off_grid");
  assert.deepEqual(checked.nearest.map(({ day, time }) => `${day} ${time}`),
    ["2026-12-17 17:40", "2026-12-17 17:20", "2026-12-17 18:00"]);
});


test("model booking requires the inbound clinic and conversation and binds the new row to them", () => {
  const db = getDbInstance();
  const own = { ...ctx, phone: "201001620201@s.whatsapp.net" };
  const args = { day: "2026-12-19", time: "10:00", name: "سلمى حسن", clinic_id: 99999, phone: "201001620202" };
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM appointment").get() as { n: number }).n;
  const before = count();
  assert.equal((runClinicTool("book_appointment", args, { ...own, clinicId: 99999 }) as { ok: boolean }).ok, false);
  assert.equal((runClinicTool("book_appointment", args, { ...own, phone: "201001620201@g.us" }) as { ok: boolean }).ok, false);
  assert.equal(count(), before);
  const book = runClinicTool("book_appointment", args, own) as { ok: boolean; appointment_id: string };
  assert.equal(book.ok, true);
  assert.deepEqual(db.prepare("SELECT clinic_id, phone FROM appointment WHERE id = ?").get(book.appointment_id),
    { clinic_id: clinic.id, phone: "201001620201" });
});

for (const tool of ["cancel_appointment", "reschedule_appointment"] as const) {
  test(`${tool} writes only the current clinic and conversation's active appointment and reminders`, () => {
    const db = getDbInstance();
    const other = createClinic({ ...clinic, id: undefined, slug: `scope-${tool}`, name: `Scope ${tool}` } as never);
    const phone = tool === "cancel_appointment" ? "201001620203" : "201001620204";
    const original = tool === "cancel_appointment" ? "2026-12-21T10:00:00" : "2026-12-22T10:00:00";
    const end = original.replace("10:00:00", "10:30:00");
    const fixture = (clinicId: number, ownerPhone: string, start_at: string, end_at: string) => createAppointment({
      clinic_id: clinicId, phone: ownerPhone, name: "سلمى حسن", status: "confirmed", start_at, end_at,
    });
    const own = fixture(clinic.id, phone, original, end);
    const anotherChat = fixture(clinic.id, "201001620205", original.replace("10:", "11:"), end.replace("10:", "11:"));
    const anotherClinic = fixture(other.id, phone, original, end);
    const seedReminder = (id: string, clinicId: number, appointmentId: string) => db.prepare(
      "INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status) VALUES (?, ?, ?, ?, 'pending')"
    ).run(id, clinicId, appointmentId, "2026-12-20T07:00:00Z");
    seedReminder(`${tool}-scoped`, clinic.id, own.id);
    seedReminder(`${tool}-other`, other.id, anotherClinic.id);
    // Simulate a stale reminder incorrectly associated with our booking across a clinic boundary.
    seedReminder(`${tool}-mismatched`, other.id, own.id);
    const outcome = (id: unknown, scope = { ...ctx, phone }) => runClinicTool(tool, {
      appointment_id: id, day: original.slice(0, 10), time: "13:00",
    }, scope) as { ok: boolean };
    const snapshot = (id: string) => db.prepare("SELECT status, start_at FROM appointment WHERE id = ?").get(id);
    const foreignBefore = [snapshot(anotherClinic.id), snapshot(anotherChat.id)];
    for (const id of [anotherClinic.id, anotherChat.id, 7]) assert.equal(outcome(id).ok, false);
    assert.equal(outcome(own.id, { ...ctx, phone: "201001620205" }).ok, false);
    assert.equal(outcome(own.id, { ...ctx, phone: "20100162020" }).ok, false);
    assert.deepEqual([snapshot(anotherClinic.id), snapshot(anotherChat.id)], foreignBefore);
    assert.equal(outcome(own.id, { ...ctx, phone: `${phone}@c.us` }).ok, true);
    const reminder = (id: string) => (db.prepare("SELECT status FROM reminder WHERE id = ?").get(id) as { status: string }).status;
    assert.equal(reminder(`${tool}-scoped`), "superseded");
    assert.equal(reminder(`${tool}-other`), "pending");
    assert.equal(reminder(`${tool}-mismatched`), "pending");
  });
}

test("model staff notification requires the inbound clinic and preserves a distinct LID conversation", () => {
  const db = getDbInstance();
  const key = "12345678901@lid";
  const own = { ...ctx, phone: key, turnId: "notification-scope" };
  const args = { reason: "not_recorded", what_the_patient_asked: "Parking test?", clinic_id: 99999, phone: "12345678901" };
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM notification").get() as { n: number }).n;
  const before = count();
  assert.equal((runClinicTool("escalate_to_staff", args, { ...own, clinicId: 99999 }) as { ok: boolean }).ok, false);
  assert.equal((runClinicTool("escalate_to_staff", args, { ...own, phone: "12345678901@g.us" }) as { ok: boolean }).ok, false);
  assert.equal(count(), before);
  const result = runClinicTool("escalate_to_staff", args, own) as { ok: boolean; notification_id: number };
  assert.equal(result.ok, true);
  assert.deepEqual(db.prepare("SELECT clinic_id, phone FROM notification WHERE id = ?").get(result.notification_id),
    { clinic_id: clinic.id, phone: key });
});
