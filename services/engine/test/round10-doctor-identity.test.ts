/**
 * A doctor's stable identity, and no silent tenant fallback on the portal (2026-12-11).
 *
 * The overlap check used to key on the doctor's name as typed, so renaming a doctor re-opened
 * every slot they already held and a second patient could be booked into the same hour. The fix
 * is an id on the doctor in the clinic's list, carried on the appointment, with the name kept as
 * the fallback for rows written before the column existed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r10doc-"));
process.env.DB_PATH = path.join(work, "r10doc.db");
process.env.PORTAL_SESSION_SECRET = "r10-test-secret-0123456789abcdef0123456789abcd";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, getClinic, getClinicById, updateClinic, type Clinic } from "../src/db/clinic.js";
import {
  createAppointment,
  isSlotFree,
  listAppointments,
} from "../src/db/appointment.js";
import { createUser } from "../src/db/user.js";
import { createApp } from "../src/server.js";
import { signPortalToken } from "../src/portalAuth.js";
import { doctorIdFor } from "../src/doctors.js";
import type { Express } from "express";

let app: Express;
let clinic: Clinic;

const DAY = "2026-12-14";

before(() => {
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الهوية",
    address: "شارع ٧",
    phone: "+201000000701",
    slug: "r10-identity",
    status: "active",
    working_hours: { sat: [["09:00", "14:00"]], sun: [["09:00", "14:00"]], mon: [["09:00", "14:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("every doctor in the clinic's list carries an id, stable across updates", () => {
  const first = getClinic()!;
  const id = first.doctors?.[0]?.id;
  assert.equal(typeof id, "string", "the doctor has an id");
  assert.ok(String(id).length > 0, "the id is not empty");

  // An unrelated update keeps the same id.
  const same = updateClinic(first.id, { slot_minutes: 25 });
  assert.equal(same?.doctors?.[0]?.id, id, "an update that does not touch the doctors keeps the id");
  updateClinic(first.id, { slot_minutes: 20 });

  // A second doctor gets their own id, and the first keeps theirs.
  const two = updateClinic(first.id, {
    doctors: [
      { name: "د. سامي", specialty: "باطنة" },
      { name: "د. هالة", specialty: "أطفال" },
    ],
  });
  assert.equal(two?.doctors?.[0]?.id, id, "the existing doctor keeps their id when another is added");
  assert.ok(two?.doctors?.[1]?.id, "the new doctor gets an id");
  assert.notEqual(two?.doctors?.[1]?.id, id, "the new doctor's id is their own");
  updateClinic(first.id, { doctors: [{ name: "د. سامي", specialty: "باطنة" }] });
});

test("a doctor renamed after they hold bookings keeps those slots closed", () => {
  const current = getClinic()!;
  const doctorId = doctorIdFor(current.doctors, "د. سامي");
  assert.ok(doctorId, "the booking resolves the doctor's id from the clinic's list");

  createAppointment({
    clinic_id: current.id,
    phone: "+201000000711",
    name: "مريض أول",
    doctor_name: "د. سامي",
    doctor_id: doctorId,
    start_at: `${DAY}T10:00`,
    end_at: `${DAY}T10:20`,
    status: "confirmed",
  });

  // The portal reads the doctor list from the API and sends it back, so a rename arrives with
  // the doctor's id attached. That is what keeps the identity across the rename.
  const renamed = updateClinic(current.id, {
    doctors: [{ id: doctorId, name: "د. سامي حسن", specialty: "باطنة" }],
  });
  assert.equal(renamed?.doctors?.[0]?.id, doctorId, "the rename keeps the doctor's id");

  // The slot calculator and the insert both see the renamed doctor's existing booking.
  assert.equal(
    isSlotFree(`${DAY}T10:00`, `${DAY}T10:20`, current.id, "د. سامي حسن", doctorId),
    false,
    "the renamed doctor's slot is still taken",
  );
  assert.throws(
    () =>
      createAppointment({
        clinic_id: current.id,
        phone: "+201000000712",
        name: "مريض تاني",
        doctor_name: "د. سامي حسن",
        doctor_id: doctorId,
        start_at: `${DAY}T10:10`,
        end_at: `${DAY}T10:30`,
        status: "confirmed",
      }),
    /overlaps/,
    "a second booking for the renamed doctor is refused",
  );

  // Rename back for the rest of the file.
  updateClinic(current.id, { doctors: [{ id: doctorId, name: "د. سامي", specialty: "باطنة" }] });
});

test("a rename made before the upgrade is recovered when the clinic has one doctor", () => {
  const current = getClinic()!;
  const doctorId = doctorIdFor(current.doctors, "د. سامي")!;
  const db = getDbInstance();

  // The measured week-one case: two bookings written under the old spelling, then the doctor is
  // renamed in the list, then the new version boots.
  for (const [id, phone, from, to] of [
    ["pre-10", "+201000000741", `${DAY}T10:00`, `${DAY}T10:20`],
    ["pre-11", "+201000000742", `${DAY}T11:00`, `${DAY}T11:20`],
  ] as const) {
    db.prepare(
      `INSERT INTO appointment (id, clinic_id, phone, name, doctor_name, doctor_id, start_at, end_at, status, source, created_at, updated_at)
       VALUES (?, ?, ?, 'مريض قديم', 'د. سامي', NULL, ?, ?, 'confirmed', 'whatsapp', ?, ?)`,
    ).run(id, current.id, phone, from, to, new Date().toISOString(), new Date().toISOString());
  }
  const renamed = updateClinic(current.id, {
    doctors: [{ id: doctorId, name: "د. سامي أحمد", specialty: "باطنة" }],
  });
  assert.equal(renamed?.doctors?.[0]?.id, doctorId, "the rename kept the id");

  resetDbInstance();
  const after = getDbInstance();
  const rows = after
    .prepare("SELECT id, doctor_id FROM appointment WHERE id IN ('pre-10', 'pre-11') ORDER BY id")
    .all() as Array<{ id: string; doctor_id: string | null }>;
  assert.deepEqual(rows, [
    { id: "pre-10", doctor_id: doctorId },
    { id: "pre-11", doctor_id: doctorId },
  ], "with one doctor in the list, the old spelling is unambiguously theirs and both rows are linked");

  // The action that motivated this: a new booking under the current name at both times.
  for (const [from, to] of [[`${DAY}T10:00`, `${DAY}T10:20`], [`${DAY}T11:00`, `${DAY}T11:20`]] as const) {
    assert.equal(
      isSlotFree(from, to, current.id, "د. سامي أحمد", doctorId),
      false,
      `the renamed doctor's slot ${from} is still taken`,
    );
    assert.throws(
      () =>
        createAppointment({
          clinic_id: current.id,
          phone: "+201000000743",
          name: "مريض جديد",
          doctor_name: "د. سامي أحمد",
          doctor_id: doctorId,
          start_at: from,
          end_at: to,
          status: "confirmed",
        }),
      /overlaps/,
      `a new booking at ${from} under the current name is refused`,
    );
  }

  // Rename back so the rest of the file sees the original name.
  updateClinic(current.id, { doctors: [{ id: doctorId, name: "د. سامي", specialty: "باطنة" }] });
});

test("with more than one doctor an unmatched name stays unlinked and blocks by name", () => {
  const multi = createClinic({
    name: "عيادة طبيبين",
    address: "شارع ١٠",
    phone: "+201000000704",
    slug: "r10-two-doctors",
    status: "active",
    working_hours: { sat: [["09:00", "14:00"]] },
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. منى", specialty: "باطنة" },
      { name: "د. كريم", specialty: "أطفال" },
    ],
  });
  const monaId = doctorIdFor(multi.doctors, "د. منى")!;
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, doctor_name, doctor_id, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('multi-match', ?, '+201000000751', 'مريض', 'د. منى', NULL, ?, ?, 'confirmed', 'whatsapp', ?, ?)`,
  ).run(multi.id, `${DAY}T09:00`, `${DAY}T09:20`, new Date().toISOString(), new Date().toISOString());
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, doctor_name, doctor_id, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('multi-unmatched', ?, '+201000000752', 'مريض', 'د. مجهول', NULL, ?, ?, 'confirmed', 'whatsapp', ?, ?)`,
  ).run(multi.id, `${DAY}T09:20`, `${DAY}T09:40`, new Date().toISOString(), new Date().toISOString());

  resetDbInstance();
  const rows = getDbInstance()
    .prepare("SELECT id, doctor_id FROM appointment WHERE id IN ('multi-match', 'multi-unmatched') ORDER BY id")
    .all() as Array<{ id: string; doctor_id: string | null }>;
  assert.deepEqual(rows, [
    { id: "multi-match", doctor_id: monaId },
    { id: "multi-unmatched", doctor_id: null },
  ], "the named row is linked; the unknown name is not guessed onto either doctor");

  // It still holds its slot by name, so the upgrade never double-books it.
  assert.equal(
    isSlotFree(`${DAY}T09:20`, `${DAY}T09:40`, multi.id, "د. مجهول", null),
    false,
    "an unmatched row still blocks its slot by name",
  );
  // And it was not linked to either real doctor: their other slots stay free.
  assert.equal(
    isSlotFree(`${DAY}T10:00`, `${DAY}T10:20`, multi.id, "د. منى", monaId),
    true,
    "no real doctor's calendar was polluted by the guess",
  );
});

test("an upgraded volume gets doctor ids at boot, and its bookings follow on the same boot", () => {
  const db = getDbInstance();
  // A clinic row as the old code wrote it: names and specialties, no ids.
  const legacy = db
    .prepare(
      `INSERT INTO clinic (name, address, phone, slug, status, working_hours, slot_minutes, tz, doctors, services, price_list, holidays, breaks)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      "عيادة قديمة",
      "شارع ٩",
      "+201000000703",
      "r10-legacy",
      "active",
      JSON.stringify({ sat: [["09:00", "14:00"]] }),
      20,
      "Africa/Cairo",
      JSON.stringify([{ name: "د. قديم", specialty: "عام" }]),
      "[]",
      "[]",
      "[]",
      "[]",
    );
  const legacyId = Number(legacy.lastInsertRowid);
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, doctor_name, doctor_id, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('legacy-row', ?, '+201000000731', 'مريض قديم', 'د. قديم', NULL, ?, ?, 'confirmed', 'whatsapp', ?, ?)`,
  ).run(legacyId, `${DAY}T09:20`, `${DAY}T09:40`, new Date().toISOString(), new Date().toISOString());

  resetDbInstance();
  const after = getDbInstance();
  const doctors = JSON.parse(
    (after.prepare("SELECT doctors FROM clinic WHERE id = ?").get(legacyId) as { doctors: string }).doctors,
  ) as Array<{ id?: string; name?: string }>;
  assert.equal(typeof doctors[0]?.id, "string", "the boot gives the legacy doctor an id");
  assert.ok(String(doctors[0]?.id).length > 0, "the id is not empty");
  assert.equal(doctors[0]?.name, "د. قديم", "the doctor's name is untouched");

  const row = after.prepare("SELECT doctor_id FROM appointment WHERE id = 'legacy-row'").get() as {
    doctor_id: string | null;
  };
  assert.equal(row.doctor_id, doctors[0]?.id, "the same boot fills the booking's doctor id");

  // Idempotent: another boot keeps the same ids.
  resetDbInstance();
  const again = JSON.parse(
    (getDbInstance().prepare("SELECT doctors FROM clinic WHERE id = ?").get(legacyId) as { doctors: string }).doctors,
  ) as Array<{ id?: string }>;
  assert.equal(again[0]?.id, doctors[0]?.id, "a second boot does not mint new ids");
});

test("the portal refuses a session whose clinic does not exist instead of using the first clinic", async () => {
  // A clinic that goes away while its accounts remain. `the first clinic` would be a different
  // tenant, which is exactly what the old fallback handed back.
  const gone = createClinic({
    name: "عيادة اتشالت",
    address: "شارع ٨",
    phone: "+201000000702",
    slug: "r10-identity-2",
    status: "active",
    working_hours: { sat: [["09:00", "14:00"]] },
    tz: "Africa/Cairo",
  });
  const orphan = createUser({
    clinic_id: gone.id,
    email: "r10-orphan@identity.test",
    password: "secret12345",
    role: "owner",
  });

  // Remove the clinic row the way a manual cleanup would, keeping the account.
  const db = getDbInstance();
  db.pragma("foreign_keys = OFF");
  db.prepare("DELETE FROM clinic WHERE id = ?").run(gone.id);
  db.pragma("foreign_keys = ON");
  assert.equal(getClinicById(gone.id), null, "the clinic row is gone");

  // The session token still verifies, so the request reaches the route: it must refuse.
  const staleToken = signPortalToken({
    userId: orphan.id,
    clinicId: gone.id,
    email: orphan.email,
    role: orphan.role,
  });
  const me = await request(app)
    .get("/api/portal/auth/me")
    .set("x-internal-token", process.env.INTERNAL_API_TOKEN ?? "")
    .set("Authorization", `Bearer ${staleToken}`);
  assert.equal(me.status, 409, `expected a refusal, got ${me.status} ${JSON.stringify(me.body)}`);
  assert.ok(!me.body?.clinic, "the response never carries a clinic");

  // Login for that account refuses too, instead of landing in another clinic.
  const login = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: orphan.email, password: "secret12345" });
  assert.equal(login.status, 409, `expected a refusal, got ${login.status} ${JSON.stringify(login.body)}`);
  assert.ok(!login.body?.clinic, "no clinic is handed to a session with no clinic of its own");

  // A normal account on a real clinic still signs in and resolves its own clinic.
  const owner = createUser({
    clinic_id: clinic.id,
    email: "r10-owner@identity.test",
    password: "secret12345",
    role: "owner",
  });
  const login2 = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: owner.email, password: "secret12345" });
  assert.equal(login2.status, 200, "a normal login still works");
  assert.equal(login2.body?.clinic?.id, clinic.id, "the session carries the account's own clinic");
});
