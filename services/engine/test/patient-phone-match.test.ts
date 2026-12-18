/**
 * Whose appointment is it (2026-12-18, parent: the cross-patient leak).
 *
 * Measured by the verifier: patient A (201000000020) booked Sunday 12:00, patient B (1000000020)
 * said «مساء الخير», and B's fact block carried A's appointment - A's time, A's doctor, A's
 * appointment id. The cause was `phone LIKE '%<last nine digits>%'` in
 * `getActiveAppointmentByPhone`, so any number sharing a tail inherited the row.
 *
 * The match is now exact, on one E.164 key, and a number that cannot be keyed matches nothing:
 * a missing appointment makes the bot ask, a wrong one makes it discuss a stranger's booking.
 * Each case runs in its own process with its own database (test recipe).
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-phone-"));
process.env.DB_PATH = path.join(work, "phone.db");

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import type { Clinic } from "../src/db/clinic.js";
import { createAppointment, getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { buildFactBlock, patientFacts } from "../src/factLayer.js";
import { toE164 } from "../src/phoneIds.js";
import { setEngineNow } from "@ai-front-desk/contracts";

let clinic: Clinic;
const APPOINTMENT_ID = "appt-A-0001";

before(() => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  getDbInstance();
  const hours: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) hours[day] = [["09:00", "21:00"]];
  clinic = createClinic({
    name: "عيادة الهوية",
    address: "7 شارع النيل، الجيزة",
    phone: "+201000000777",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
  } as never) as Clinic;
  createAppointment({
    id: APPOINTMENT_ID,
    clinic_id: clinic.id,
    phone: "201000000020",
    name: "مريض أ",
    doctor_name: "د. سارة",
    start_at: "2026-12-20T12:00:00",
    end_at: "2026-12-20T12:30:00",
    status: "confirmed",
    source: "whatsapp",
  } as never);
});

test("the patient who booked sees their own appointment", () => {
  const facts = patientFacts(clinic.id, "201000000020");
  assert.equal(facts.has_appointment, true);
  assert.equal(facts.appointment?.id, APPOINTMENT_ID);
  assert.equal(facts.appointment?.time, "12:00");
});

test("the same patient in another notation is still the same patient", () => {
  for (const form of ["+201000000020", "01000000020", "201000000020@c.us"]) {
    const facts = patientFacts(clinic.id, form);
    assert.equal(facts.has_appointment, true, `«${form}» should find the booking`);
  }
});

test("a number sharing the last nine digits does not inherit the booking", () => {
  // The verifier's measured pair: 201000000020 and 1000000020 share their last nine digits.
  const other = patientFacts(clinic.id, "1000000020");
  assert.equal(other.has_appointment, false);
  assert.equal(other.appointment, null);
});

test("a number from another country code sharing the tail does not inherit it either", () => {
  // 971000000020 is a different subscriber whose last nine digits are the same.
  assert.equal(patientFacts(clinic.id, "971000000020").has_appointment, false);
  assert.equal(getActiveAppointmentByPhone("971000000020", clinic.id), null);
});

test("a number that cannot be normalised is no appointment, never a possible match", () => {
  assert.equal(toE164("1000000020"), null);
  assert.equal(toE164(""), null);
  assert.equal(getActiveAppointmentByPhone("1000000020", clinic.id), null);
});

test("the stranger's fact block says none and carries no trace of the other patient", () => {
  const block = buildFactBlock(clinic, "1000000020", []);
  assert.equal(block.patient.has_appointment, false);
  assert.equal(block.patient.appointment, null);
  const rendered = JSON.stringify(block);
  assert.equal(rendered.includes(APPOINTMENT_ID), false, "another patient's appointment id leaked into the block");
  assert.equal(rendered.includes("د. سارة"), false, "another patient's doctor leaked into the block");
});
