/**
 * What the model is told on every turn (2026-12-18, model-first plan section 1).
 *
 * One prepared block, built from the clinic record and the patient's row before the model is
 * called. The model gets facts, never a slot list it can read as truth, and a field the clinic never
 * filled is named as missing so it knows it may not answer it.
 *
 * The block is rendered once per turn and never carries rule text: no keyword hints, no "verified
 * schedule" strings, no guard instructions. That is the whole point of the rewrite.
 */
import type { Clinic } from "./db/clinic.js";
import { getActiveAppointmentByPhone } from "./db/appointment.js";
import { clinicProfile, NOT_RECORDED, type ClinicProfile } from "./modelTools.js";
import { nowNaiveInZone } from "./booking.js";
import { engineNowMs } from "@ai-front-desk/contracts";

export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export interface PatientFacts {
  has_appointment: boolean;
  appointment: {
    id: string;
    day: string;
    time: string;
    doctor: string | null;
    status: string;
  } | null;
}

export interface FactBlock {
  today: string;
  now: string;
  tz: string;
  clinic: ClinicProfile;
  patient: PatientFacts;
  conversation: ConversationTurn[];
}

/** The last twelve messages of the thread, nothing older. */
export const CONVERSATION_WINDOW = 12;

export function patientFacts(clinicId: number, phone: string): PatientFacts {
  const row = getActiveAppointmentByPhone(phone, clinicId);
  if (!row) return { has_appointment: false, appointment: null };
  return {
    has_appointment: true,
    appointment: {
      id: row.id,
      day: String(row.start_at).slice(0, 10),
      time: String(row.start_at).slice(11, 16),
      doctor: row.doctor_name ?? null,
      status: String(row.status ?? ""),
    },
  };
}

export function buildFactBlock(
  clinic: Clinic,
  phone: string,
  history: ConversationTurn[],
  now: Date = new Date(engineNowMs()),
): FactBlock {
  const tz = clinic.tz || "Africa/Cairo";
  const nowNaive = nowNaiveInZone(tz, now);
  return {
    today: nowNaive.slice(0, 10),
    now: nowNaive.slice(0, 16),
    tz,
    clinic: clinicProfile(clinic),
    patient: patientFacts(clinic.id, phone),
    conversation: history.filter((turn) => turn?.content?.trim()).slice(-CONVERSATION_WINDOW),
  };
}

const DAY_LABEL: Record<string, string> = {
  الأحد: "Sunday",
  الاثنين: "Monday",
  الثلاثاء: "Tuesday",
  الأربعاء: "Wednesday",
  الخميس: "Thursday",
  الجمعة: "Friday",
  السبت: "Saturday",
};

/** The block as the model reads it. Missing is said out loud, never omitted. */
export function renderFactBlock(facts: FactBlock): string {
  const { clinic, patient } = facts;
  const hours = Object.entries(clinic.hours)
    .map(([day, value]) => `${DAY_LABEL[day] ?? day}: ${Array.isArray(value) ? value.join(", ") : value}`)
    .join("\n");
  const doctors = clinic.doctors.length
    ? clinic.doctors.map((d) => `- ${d.name}${d.specialty && d.specialty !== NOT_RECORDED ? ` (${d.specialty})` : ""}`).join("\n")
    : "- none recorded";
  const services = clinic.services.length
    ? clinic.services
        .map((s) => `- ${s.name}: ${s.price === NOT_RECORDED ? "price not recorded" : `${s.price} ${s.currency}`}`)
        .join("\n")
    : "- none recorded";
  const holidays = clinic.holidays.length
    ? clinic.holidays.map((h) => `- ${h.date}${h.to && h.to !== h.date ? ` to ${h.to}` : ""}${h.reason ? `: ${h.reason}` : ""}`).join("\n")
    : "- none recorded";
  const appointment = patient.has_appointment && patient.appointment
    ? `${patient.appointment.day} at ${patient.appointment.time}${patient.appointment.doctor ? ` with ${patient.appointment.doctor}` : ""} (id ${patient.appointment.id}, ${patient.appointment.status})`
    : "none";
  return [
    "== THE CLINIC ==",
    `name: ${clinic.name}`,
    `address: ${clinic.address}`,
    `phone: ${clinic.phone}`,
    "opening hours:",
    hours,
    "holidays and closures:",
    holidays,
    "doctors:",
    doctors,
    "services and prices:",
    services,
    "",
    "== THIS PATIENT ==",
    `appointment: ${appointment}`,
    "",
    "== NOW ==",
    `today is ${facts.today}, the local time is ${facts.now} (${facts.tz})`,
    "",
    "A field that says not_recorded was never written down: you do not know it. Say you do not know and hand the question to the clinic team with escalate_to_staff. Never fill it in yourself.",
  ].join("\n");
}
