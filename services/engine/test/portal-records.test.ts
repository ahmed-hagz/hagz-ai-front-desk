/**
 * Patient record, manual reschedule and search (2026-12-09).
 *
 * The clinic-side jobs these cover: a receptionist opening one patient's whole file, moving
 * a booking without breaking the clinic's own rules, and finding a patient by name or phone.
 * Every one of them is clinic-scoped.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import { AppointmentConflictError, createAppointment } from "../src/db/appointment.js";
import { DEFAULT_DOCTOR_AR } from "../src/doctors.js";
import { upsertCustomer } from "../src/db/customer.js";
import { createUser } from "../src/db/user.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-records-"));
process.env.DB_PATH = path.join(work, "records.db");
process.env.PORTAL_SESSION_SECRET = "records-secret-0123456789abcdef0123456789ab";

// 2036-08-09 is a Saturday.
const SAT = "2036-08-09";
const WORKING = { sat: [["09:00", "12:00"]] };

let app: ReturnType<typeof createApp>;
let clinicA: Clinic;
let clinicB: Clinic;
let tokenA: string;
let apptA: { id: string };

function tokenFor(clinic: Clinic, email: string): string {
  const owner = createUser({ clinic_id: clinic.id, email, password: "secret12345", role: "owner" });
  return signPortalToken({
    userId: owner.id,
    clinicId: clinic.id,
    email: owner.email,
    role: owner.role,
  });
}

before(() => {
  getDbInstance();
  bootstrapClinic();
  clinicA = createClinic({
    name: "عيادة السجلات",
    address: "شارع ١",
    phone: "+201000001111",
    slug: "records-a",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
  clinicB = createClinic({
    name: "عيادة تانية",
    address: "شارع ٢",
    phone: "+201000002222",
    slug: "records-b",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });

  apptA = createAppointment({
    clinic_id: clinicA.id,
    phone: "01000000001",
    name: "منى سعيد",
    doctor_name: null,
    start_at: `${SAT}T09:00:00`,
    end_at: `${SAT}T09:20:00`,
    status: "confirmed",
    source: "whatsapp",
  });
  // A second booking, so the moved one has somewhere to conflict with.
  createAppointment({
    clinic_id: clinicA.id,
    phone: "01000000002",
    name: "سامي",
    doctor_name: null,
    start_at: `${SAT}T10:00:00`,
    end_at: `${SAT}T10:20:00`,
    status: "confirmed",
    source: "whatsapp",
  });
  // Same phone number at the other clinic: must never appear in clinic A's record.
  createAppointment({
    clinic_id: clinicB.id,
    phone: "01000000001",
    name: "منى سعيد",
    doctor_name: null,
    start_at: `${SAT}T11:00:00`,
    end_at: `${SAT}T11:20:00`,
    status: "confirmed",
    source: "whatsapp",
  });
  upsertCustomer({ phone: "01000000001", name: "منى سعيد", language: "ar" }, clinicA.id);

  tokenA = tokenFor(clinicA, "records-a@clinic.test");
  app = createApp();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("patient record shows their bookings, and only their clinic's", async () => {
  const res = await request(app)
    .get("/api/portal/patients/01000000001")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.patient.name, "منى سعيد");
  const appts = res.body.appointments as Array<{ id: string; start_at: string }>;
  assert.equal(appts.length, 1, "clinic B's booking leaked into clinic A's patient record");
  assert.equal(appts[0].id, apptA.id);
  assert.ok(res.body.conversation);
});

test("an unknown number returns an empty record, not a 404 error page", async () => {
  const res = await request(app)
    .get("/api/portal/patients/01099999999")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.appointments.length, 0);
  assert.equal(res.body.patient.name, null);
});

test("reschedule: a free slot inside the clinic's hours moves the booking", async () => {
  const slots = await request(app)
    .get(`/api/portal/appointments/${apptA.id}/slots?date=${SAT}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(slots.status, 200, JSON.stringify(slots.body));
  const free = (slots.body.slots as Array<{ start_at: string }>).map((s) => s.start_at);
  assert.ok(free.includes(`${SAT}T09:20:00`), `expected 09:20 in ${free.join(",")}`);

  const res = await request(app)
    .post(`/api/portal/appointments/${apptA.id}/reschedule`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ start_at: `${SAT}T09:20:00` });
  assert.equal(res.status, 200, res.status + " " + res.text);
  assert.equal(res.body.appointment.start_at, `${SAT}T09:20:00`);
  assert.equal(res.body.appointment.end_at, `${SAT}T09:40:00`);
});

test("reschedule: a booked slot and a time outside hours are refused", async () => {
  const booked = await request(app)
    .post(`/api/portal/appointments/${apptA.id}/reschedule`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ start_at: `${SAT}T10:00:00` });
  assert.equal(booked.status, 409, "a taken slot was accepted");

  const outside = await request(app)
    .post(`/api/portal/appointments/${apptA.id}/reschedule`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ start_at: `${SAT}T13:00:00` });
  assert.equal(outside.status, 409, "a time outside working hours was accepted");

  const garbage = await request(app)
    .post(`/api/portal/appointments/${apptA.id}/reschedule`)
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ start_at: "بكرة الصبح" });
  assert.equal(garbage.status, 400);
});

test("reschedule: another clinic's appointment id is not found", async () => {
  const tokenB = tokenFor(clinicB, "records-b@clinic.test");
  const res = await request(app)
    .post(`/api/portal/appointments/${apptA.id}/reschedule`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ start_at: `${SAT}T09:40:00` });
  assert.equal(res.status, 404);
});

test("search finds a patient by name and by phone, within the clinic", async () => {
  const byName = await request(app)
    .get("/api/portal/search?q=منى")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(byName.status, 200);
  assert.ok(byName.body.patients.some((p: { phone: string }) => p.phone === "01000000001"));

  const byPhone = await request(app)
    .get("/api/portal/search?q=01000000001")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.ok(byPhone.body.appointments.length >= 1);

  const tokenB = tokenFor(clinicB, "records-b2@clinic.test");
  const otherClinic = await request(app)
    .get("/api/portal/search?q=سامي")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(otherClinic.body.appointments.length, 0, "search crossed clinics");
});

test("search ignores a one-letter query instead of dumping the whole clinic", async () => {
  const res = await request(app)
    .get("/api/portal/search?q=م")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.appointments.length, 0);
  assert.equal(res.body.patients.length, 0);
});

test("the handover queue shows only this clinic's waiting chats, for a number both clinics share", async () => {
  const { createNotification } = await import("../src/db/notification.js");
  // The same patient number is waiting at both clinics: each queue must show its own message.
  createNotification({
    clinic_id: clinicA.id,
    kind: "skipped",
    phone: "01000000001",
    message: "رسالة عيادة أ",
    detail: { action: "reply" },
  });
  createNotification({
    clinic_id: clinicB.id,
    kind: "skipped",
    phone: "01000000001",
    message: "رسالة عيادة ب",
    detail: { action: "reply" },
  });

  const res = await request(app)
    .get("/api/portal/handover")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(res.status, 200);
  const rows = (res.body.queue ?? []) as Array<{ phone: string; message?: string; kinds?: string[] }>;
  assert.ok(rows.length >= 1, "clinic A's waiting chat is missing");
  const text = JSON.stringify(rows);
  assert.ok(text.includes("رسالة عيادة أ"), "clinic A's own message should appear");
  assert.ok(!text.includes("رسالة عيادة ب"), "clinic B's message leaked into clinic A's queue");
});

test("tenant rotation: clinic B's owner cannot reach any of clinic A's records through the portal API", async () => {
  // A second, independent pass over the newest portal routes (patient record, export, status
  // changes, slots, staff) with another tenant's identifiers, rather than the route-by-route
  // checks above.
  const tokenB = tokenFor(clinicB, "records-rotation-b@clinic.test");
  const asB = (r: request.Test) => r.set("Authorization", `Bearer ${tokenB}`);
  // 01000000001 exists at BOTH clinics on purpose, so it is not a leak signal; 01000000002
  // (سامي) exists only at clinic A.
  const A_PHONE = "01000000001";
  const A_ONLY_PHONE = "01000000002";

  // The patients route echoes the phone the caller typed back in its own body, so only the
  // other routes are checked for the number itself; every route must stay free of A's data.
  const reads: Array<[string, boolean]> = [
    [`/api/portal/patients/${A_PHONE}`, true],
    ["/api/portal/appointments/export.csv", false],
    ["/api/portal/inbox", false],
    ["/api/portal/handover", false],
    ["/api/portal/notifications", false],
    ["/api/portal/reminders", false],
    ["/api/portal/users", false],
  ];
  for (const [url, echoesPhone] of reads) {
    const res = await asB(request(app).get(url));
    assert.ok(res.status < 500, `${url} errored with ${res.status}`);
    const body = res.text ?? JSON.stringify(res.body ?? "");
    if (!echoesPhone) assert.ok(!body.includes(A_ONLY_PHONE), `${url} leaked clinic A's patient phone`);
    assert.ok(!body.includes(apptA.id), `${url} leaked clinic A's appointment id`);
  }

  const writes = [
    asB(request(app).patch(`/api/portal/appointments/${apptA.id}/status`).send({ status: "cancelled" })),
    asB(request(app).patch(`/api/portal/appointments/${apptA.id}/attendance`).send({ attended: true })),
    asB(request(app).get(`/api/portal/appointments/${apptA.id}/slots`)),
  ];
  for (const res of await Promise.all(writes)) {
    assert.ok(res.status >= 400, `a write into clinic A answered ${res.status}`);
  }
});

test("tenant rotation: clinic B cannot cancel or check in clinic A's appointment", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-c@clinic.test");
  const asB = (r: request.Test) => r.set("Authorization", `Bearer ${tokenB}`);

  const cancel = await asB(
    request(app).patch(`/api/portal/appointments/${apptA.id}/status`).send({ status: "cancelled" }),
  );
  assert.equal(cancel.status, 404, "another clinic cancelled an appointment it does not own");

  const arrived = await asB(
    request(app).patch(`/api/portal/appointments/${apptA.id}/attendance`).send({ attendance_status: "arrived" }),
  );
  assert.equal(arrived.status, 404, "another clinic checked in a patient it does not own");

  const row = getDbInstance()
    .prepare("SELECT status, attendance_status FROM appointment WHERE id = ?")
    .get(apptA.id) as { status: string; attendance_status: string | null };
  assert.equal(row.status, "confirmed", "clinic A's appointment was changed by another tenant");
  assert.notEqual(row.attendance_status, "arrived");
});

test("tenant rotation: knowledge base and doctor management stay inside the clinic", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-d@clinic.test");
  const asB = (r: request.Test) => r.set("Authorization", `Bearer ${tokenB}`);

  const created = await request(app)
    .post("/api/portal/knowledge-base")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ question_key: "هل عندكم تأمين؟", answer: "بنقبل تأمين مصر للتأمين" });
  assert.equal(created.status, 200);
  const kbId = created.body.item.id as string;

  // B tries to delete A's answer and to overwrite A's doctor list.
  await asB(request(app).delete(`/api/portal/knowledge-base/${kbId}`));
  await asB(request(app).post("/api/portal/clinic/settings").send({ doctors: [{ name: "د. ب" }] }));

  const aKb = await request(app).get("/api/portal/knowledge-base").set("Authorization", `Bearer ${tokenA}`);
  assert.ok(
    aKb.body.items.some((i: { id: string }) => i.id === kbId),
    "another clinic deleted clinic A's knowledge-base item",
  );

  const aSettings = await request(app)
    .get("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${tokenA}`);
  const names = ((aSettings.body.doctors ?? []) as Array<{ name: string }>).map((d) => d.name);
  assert.ok(!names.includes("د. ب"), "another clinic overwrote clinic A's doctors");
});

test("tenant rotation: a body-supplied clinic_id cannot book into another clinic", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-e@clinic.test");
  const res = await request(app)
    .post("/api/portal/appointments/manual")
    .set("Authorization", `Bearer ${tokenB}`)
    .send({
      clinic_id: clinicA.id,
      name: "مريض ب",
      phone: "01000000077",
      start_at: `${SAT}T09:40:00`,
    });
  // The portal auth middleware already refuses a body clinic_id that is not the caller's, so the
  // booking is rejected outright rather than silently redirected.
  assert.equal(res.status, 403, JSON.stringify(res.body));
  const leaked = getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM appointment WHERE clinic_id = ? AND phone = ?")
    .get(clinicA.id, "01000000077") as { n: number };
  assert.equal(leaked.n, 0, "the booking landed in clinic A after all");
});

test("tenant rotation: another clinic's knowledge-base id cannot be overwritten", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-f@clinic.test");
  const created = await request(app)
    .post("/api/portal/knowledge-base")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ question_key: "هل بتقبلوا تأمين؟", answer: "أيوه بنقبل تأمين مصر للتأمين" });
  const kbId = created.body.item.id as string;

  const hijack = await request(app)
    .post("/api/portal/knowledge-base")
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ id: kbId, question_key: "هل بتقبلوا تأمين؟", answer: "لا، مفيش تأمين هنا" });
  assert.equal(hijack.status, 404, "clinic B overwrote clinic A's knowledge-base answer");

  const aKb = await request(app).get("/api/portal/knowledge-base").set("Authorization", `Bearer ${tokenA}`);
  const row = (aKb.body.items as Array<{ id: string; answer: string }>).find((i) => i.id === kbId);
  assert.ok(row, "clinic A's item disappeared");
  assert.match(row!.answer, /بنقبل تأمين/, "clinic A's answer was changed by another clinic");
});

test("tenant rotation: call-next only moves the caller's own queue", async () => {
  const db = getDbInstance();
  db.prepare("UPDATE appointment SET attendance_status = 'in_consultation' WHERE id = ?").run(apptA.id);
  const tokenB = tokenFor(clinicB, "records-rotation-g@clinic.test");

  const res = await request(app)
    .post("/api/portal/appointments/call-next")
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ finish_current: true });
  assert.ok(res.status < 500, `call-next errored with ${res.status}`);

  const row = db.prepare("SELECT attendance_status FROM appointment WHERE id = ?").get(apptA.id) as {
    attendance_status: string;
  };
  assert.equal(row.attendance_status, "in_consultation", "another clinic's call-next moved clinic A's patient");
  db.prepare("UPDATE appointment SET attendance_status = 'scheduled' WHERE id = ?").run(apptA.id);
});

test("tenant rotation: reminders for another clinic's appointment are not returned", async () => {
  const db = getDbInstance();
  db.prepare(
    "INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status) VALUES (?, ?, ?, ?, ?)",
  ).run("rem_rotation_a1", clinicA.id, apptA.id, "2036-08-08T20:00:00Z", "pending");

  const tokenB = tokenFor(clinicB, "records-rotation-h@clinic.test");
  const other = await request(app)
    .get(`/api/portal/reminders?appointment_id=${apptA.id}`)
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(other.status, 200);
  assert.equal(other.body.reminders.length, 0, "another clinic's reminders were returned by appointment id");

  const own = await request(app)
    .get(`/api/portal/reminders?appointment_id=${apptA.id}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.ok(own.body.reminders.length >= 1, "the owning clinic lost its own reminders");
});

test("tenant rotation: the clinic list belongs to the caller, not to the email in the query", async () => {
  const aEmail = "records-known-a@clinic.test";
  const tokenA2 = tokenFor(clinicA, aEmail);
  const tokenB = tokenFor(clinicB, "records-rotation-i@clinic.test");

  const peek = await request(app)
    .get(`/api/portal/user/clinics?email=${encodeURIComponent(aEmail)}`)
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(peek.status, 403, "clinic B listed clinic A's owner's clinics");

  const own = await request(app)
    .get("/api/portal/user/clinics")
    .set("Authorization", `Bearer ${tokenA2}`);
  assert.equal(own.status, 200);
  assert.ok(own.body.clinics.some((c: { id: number }) => c.id === clinicA.id));
});

test("tenant rotation: the clinic picker page needs the session that owns the email", async () => {
  const aEmail = "records-known-a2@clinic.test";
  const tokenA3 = tokenFor(clinicA, aEmail);

  const anonymous = await request(app).get(`/select-clinic?email=${encodeURIComponent(aEmail)}`);
  assert.equal(anonymous.status, 302);
  assert.match(String(anonymous.headers.location), /\/login/);

  const tokenB = tokenFor(clinicB, "records-rotation-j@clinic.test");
  const wrongUser = await request(app)
    .get(`/select-clinic?email=${encodeURIComponent(aEmail)}`)
    .set("Cookie", `portal_token=${tokenB}`);
  assert.equal(wrongUser.status, 302, "another account's clinic list was rendered");

  const owner = await request(app)
    .get(`/select-clinic?email=${encodeURIComponent(aEmail)}`)
    .set("Cookie", `portal_token=${tokenA3}`);
  assert.equal(owner.status, 200);
  assert.ok(owner.text.includes("عيادة السجلات"), "the owner did not see their own clinic");
});

test("tenant rotation: the clinic list shows only the caller's own clinic", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-k@clinic.test");
  const res = await request(app).get("/api/clinics").set("Authorization", `Bearer ${tokenB}`);
  assert.equal(res.status, 200);
  const ids = (res.body.clinics as Array<{ id: number }>).map((c) => c.id);
  assert.ok(ids.includes(clinicB.id), "B lost its own clinic");
  assert.ok(!ids.includes(clinicA.id), "B read clinic A's record from the clinic list");
  assert.ok(!ids.includes(1), "B read the bootstrap clinic's record");
});

test("the operator credential still lists every clinic", async () => {
  const prev = process.env.INTERNAL_API_TOKEN;
  process.env.INTERNAL_API_TOKEN = "operator-secret-records";
  try {
    const res = await request(app)
      .get("/api/clinics")
      .set("x-internal-token", "operator-secret-records");
    assert.equal(res.status, 200);
    const ids = (res.body.clinics as Array<{ id: number }>).map((c) => c.id);
    assert.ok(ids.includes(clinicA.id) && ids.includes(clinicB.id), "the operator lost the tenant list");
  } finally {
    if (prev === undefined) delete process.env.INTERNAL_API_TOKEN;
    else process.env.INTERNAL_API_TOKEN = prev;
  }
});

test("tenant rotation: the dashboard switcher lists only the caller's own clinics", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-l@clinic.test");
  const res = await request(app).get("/dashboard").set("Cookie", `portal_token=${tokenB}`);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("عيادة تانية"), "B lost its own clinic in the switcher");
  assert.ok(!res.text.includes("عيادة السجلات"), "B saw clinic A's name in the dashboard switcher");

  const portalPage = await request(app)
    .get("/portal/overview")
    .set("Cookie", `portal_token=${tokenB}`);
  assert.equal(portalPage.status, 200);
  assert.ok(portalPage.text.includes("عيادة تانية"), "B lost its own clinic on the portal page");
  assert.ok(!portalPage.text.includes("عيادة السجلات"), "B saw clinic A's name on the portal page");
});

test("tenant rotation: another clinic's patient is empty in every phone form", async () => {
  const tokenB = tokenFor(clinicB, "records-rotation-m@clinic.test");
  for (const phone of ["01000000001", "201000000001", "01000000001@s.whatsapp.net"]) {
    const res = await request(app)
      .get(`/api/portal/patients/${encodeURIComponent(phone)}`)
      .set("Authorization", `Bearer ${tokenB}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.patient.name, null, `B read A's patient name via ${phone}`);
    const ids = (res.body.appointments as Array<{ id: string }>).map((a) => a.id);
    assert.ok(!ids.includes(apptA.id), `B read A's booking via ${phone}`);
  }
});

// ── manual booking: wall clock, and doctor identity ──────────────────────────
// Two representations of one thing meeting badly (2026-12-11): a wall clock parsed in the
// process timezone, and one doctor stored under two strings. Its own clinic and day, so these
// cases never collide with the bookings the tests above rely on.

const MON = "2036-08-11"; // a Monday: 2036-08-09 is a Saturday
let bookingC: { clinic: Clinic; token: string } | null = null;
function bookingClinic(): { clinic: Clinic; token: string } {
  if (bookingC) return bookingC;
  const clinic = createClinic({
    name: "عيادة المواعيد",
    address: "شارع ٣",
    phone: "+201000003333",
    slug: "records-c",
    status: "active",
    working_hours: { mon: [["09:00", "18:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
  bookingC = { clinic, token: tokenFor(clinic, "records-c@clinic.test") };
  return bookingC;
}

test("manual booking: end_at follows start_at by the slot length, and a second overlapping booking is refused", async () => {
  const { token } = bookingClinic();
  const res = await request(app)
    .post("/api/portal/appointments/manual")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "مريض يدوي", phone: "01000000091", start_at: `${MON}T10:00` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // 20-minute slots. The old code did `new Date(start_at)` + toISOString(), which parsed the wall
  // clock in the process timezone: with TZ=Africa/Cairo that stored end_at two hours before
  // start_at (10:00 → 08:20).
  assert.equal(res.body.appointment.end_at, `${MON}T10:20:00`, "end_at is not start_at + slot");
  assert.ok(
    res.body.appointment.end_at > res.body.appointment.start_at,
    "end_at is not after start_at",
  );

  // A negative interval matches no overlap test, so this only refuses while the arithmetic holds.
  const clash = await request(app)
    .post("/api/portal/appointments/manual")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "مريض تاني", phone: "01000000092", start_at: `${MON}T10:10` });
  assert.equal(clash.status, 409, JSON.stringify(clash.body));
});

test("doctor identity: the same doctor with and without a title is one calendar", async () => {
  const { token } = bookingClinic();
  const first = await request(app)
    .post("/api/portal/appointments/manual")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "مريض د", phone: "01000000093", doctor_name: "سارة", start_at: `${MON}T11:00` });
  assert.equal(first.status, 200, JSON.stringify(first.body));

  const second = await request(app)
    .post("/api/portal/appointments/manual")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "مريض ه", phone: "01000000094", doctor_name: "د. سارة", start_at: `${MON}T11:10` });
  assert.equal(second.status, 409, "د. سارة and سارة must be the same doctor to the conflict check");
});

test("doctor identity: both booking paths write one placeholder when the clinic has no doctors", async () => {
  const { clinic, token } = bookingClinic();
  // The clinic has no doctors list, so the manual route writes the shared placeholder.
  const res = await request(app)
    .post("/api/portal/appointments/manual")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "مريض و", phone: "01000000095", start_at: `${MON}T12:00` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.appointment.doctor_name, DEFAULT_DOCTOR_AR);

  // The WhatsApp path writes the same placeholder, so its booking must see the manual one.
  assert.throws(
    () =>
      createAppointment({
        clinic_id: clinic.id,
        phone: "01000000096",
        name: "مريض ز",
        doctor_name: DEFAULT_DOCTOR_AR,
        start_at: `${MON}T12:10:00`,
        end_at: `${MON}T12:30:00`,
        status: "confirmed",
        source: "whatsapp",
      }),
    AppointmentConflictError,
    "the two booking paths cannot see each other's appointments",
  );

  // A row written before this fix, under the manual route's old placeholder, is the same doctor.
  createAppointment({
    clinic_id: clinic.id,
    phone: "01000000097",
    name: "مريض قديم",
    doctor_name: "د. الكشف العام",
    start_at: `${MON}T13:00:00`,
    end_at: `${MON}T13:20:00`,
    status: "confirmed",
    source: "manual",
  });
  assert.throws(
    () =>
      createAppointment({
        clinic_id: clinic.id,
        phone: "01000000098",
        name: "مريض جديد",
        doctor_name: DEFAULT_DOCTOR_AR,
        start_at: `${MON}T13:10:00`,
        end_at: `${MON}T13:30:00`,
        status: "confirmed",
        source: "whatsapp",
      }),
    AppointmentConflictError,
    "an appointment written under the old placeholder is invisible to the new one",
  );
});
