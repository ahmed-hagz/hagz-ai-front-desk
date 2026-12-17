/**
 * Multi-clinic live sweep — real model, real engine, throwaway SQLite.
 *
 * Seeds three clinics with genuinely different configurations and drives conversations
 * through `/internal/event` with the clinic id the gateway would attach, then checks the
 * database and the transcripts:
 *
 *   A  one doctor, morning+evening, a 10:00-10:20 break, a one-off holiday, 60-min cutoff
 *   B  two doctors with different days/hours/slot lengths (one off on Wednesday)
 *   C  a Riyadh clinic in another timezone, open one day a week
 *
 * Nothing is sent to WhatsApp. Usage:
 *   LLM_API_KEY=... LLM_PROVIDER=gemini npx tsx scripts/live-multiclinic.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-multi-"));
process.env.DB_PATH = path.join(work, "multi.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN ?? "live-multi-token";
process.env.PORTAL_SESSION_SECRET =
  process.env.PORTAL_SESSION_SECRET ?? "live-multi-portal-secret-0123456789abcdef";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const CAIRO = "Africa/Cairo";
const RIYADH = "Asia/Riyadh";

function dayInZone(tz: string, offsetDays = 0): string {
  const ms = Date.now() + offsetDays * 86_400_000;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

function weekdayOf(day: string): string {
  return ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(`${day}T00:00:00Z`).getUTCDay()];
}

type Scenario = {
  id: string;
  clinic: "A" | "B" | "C";
  note: string;
  turns: string[];
  /** Reuse a phone across clinics to prove the two conversations stay separate. */
  phone?: string;
};

/** One number that talks to two clinics in this run. */
const SHARED_PHONE = "01000003050";

const TOMORROW = dayInZone(CAIRO, 1);
const HOLIDAY = dayInZone(CAIRO, 3);
const TOMORROW_RIYADH = dayInZone(RIYADH, 1);

const SCENARIOS: Scenario[] = [
  {
    id: "A1-morning",
    clinic: "A",
    note: "single-doctor clinic, vague morning request",
    turns: ["السلام عليكم", "عايز أحجز موعد بكرة الصبح", "اسمي محمد"],
  },
  {
    id: "A2-break",
    clinic: "A",
    note: "asks for a time inside the 10:00-10:20 break",
    turns: ["عايز أحجز بكرة الساعة 10:10 الصبح", "طيب أقرب ميعاد بعد كده إيه؟", "اسمي هدى"],
  },
  {
    id: "A3-holiday",
    clinic: "A",
    note: "asks for the one-off holiday date",
    turns: [`عايز أحجز يوم ${HOLIDAY} الصبح`, "طيب أول يوم متاح بعد كده إمتى؟"],
  },
  {
    id: "A4-past",
    clinic: "A",
    note: "asks for a past/closed time today",
    turns: ["عايز أحجز النهاردة الساعة 8 الصبح", "طيب بكرة الصبح فيه إيه؟"],
  },
  {
    id: "A5-flow",
    clinic: "A",
    note: "book, then reschedule, then cancel",
    turns: [
      "عايز أحجز بكرة الساعة 9:20 الصبح",
      "اسمي سارة",
      "أيوه أكد",
      "عايز أأجل الموعد لبكرة الساعة 9:40",
      "أيوه حوله",
      "عايز ألغي الحجز",
      "أيوه الغيه",
    ],
  },
  {
    id: "A6-cross-clinic",
    clinic: "A",
    note: "same phone as B1, different clinic — two separate patients",
    phone: SHARED_PHONE,
    turns: ["عايز أحجز بكرة الساعة 11:00 الصبح", "اسمي كريم"],
  },
  {
    id: "B1-doctor-choice",
    clinic: "B",
    note: "two doctors: must ask which one, then respect his day off",
    phone: SHARED_PHONE,
    turns: ["عايز أحجز موعد", "د. كريم فؤاد", `ينفع الأربعاء ${dayInZone(CAIRO, 2)}؟`, "طيب بكرة الصبح"],
  },
  {
    id: "B2-other-doctor",
    clinic: "B",
    note: "the second doctor's own hours and slot length",
    turns: ["عايز أحجز مع د. هالة سمير", "بكرة بعد الضهر", "اسمي منى", "أيوه"],
  },
  {
    id: "C1-riyadh",
    clinic: "C",
    note: "Riyadh clinic open one day a week",
    turns: ["السلام عليكم", "عايز أحجز موعد", "أي يوم متاح", "اسمي عبد الله"],
  },
];

async function main() {
  const { bootstrapClinic, createClinic } = await import("../services/engine/src/db/clinic.js");
  const { createAppointment, listAppointments } = await import(
    "../services/engine/src/db/appointment.js"
  );
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");

  bootstrapClinic();

  const clinicA = createClinic({
    name: "عيادة النور للأسنان",
    address: "١٢ شارع التحرير، الدقي",
    phone: "+201000000101",
    slug: "live-a",
    status: "active",
    working_hours: {
      sat: [["09:00", "12:00"], ["17:00", "21:00"]],
      sun: [["09:00", "12:00"], ["17:00", "21:00"]],
      mon: [["09:00", "12:00"], ["17:00", "21:00"]],
      tue: [["09:00", "12:00"], ["17:00", "21:00"]],
      wed: [["09:00", "12:00"], ["17:00", "21:00"]],
      thu: [["09:00", "12:00"], ["17:00", "21:00"]],
      // Friday closed
    },
    slot_minutes: 20,
    tz: CAIRO,
    min_lead_minutes: 60,
    breaks: [{ start: "10:00", end: "10:20" }],
    holidays: [{ date: HOLIDAY, reason: "إجازة رسمية" }],
    doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان" }],
    price_list: [{ service: "كشف أسنان", price: 300 }],
  });

  const clinicB = createClinic({
    name: "مركز الشفاء الطبي",
    address: "٥ شارع الهرم، الجيزة",
    phone: "+201000000102",
    slug: "live-b",
    status: "active",
    working_hours: {
      sun: [["09:00", "15:00"]],
      mon: [["09:00", "15:00"]],
      tue: [["09:00", "15:00"]],
      wed: [["09:00", "15:00"]],
      thu: [["09:00", "15:00"]],
      sat: [["09:00", "15:00"]],
    },
    slot_minutes: 20,
    tz: CAIRO,
    doctors: [
      {
        name: "د. كريم فؤاد",
        specialty: "باطنة",
        days_off: ["wed"],
        working_hours: {
          sun: [["09:00", "12:00"]],
          mon: [["09:00", "12:00"]],
          tue: [["09:00", "12:00"]],
          thu: [["09:00", "12:00"]],
          sat: [["09:00", "12:00"]],
        },
        slot_minutes: 20,
      },
      {
        name: "د. هالة سمير",
        specialty: "جلدية",
        working_hours: {
          sun: [["12:00", "15:00"]],
          mon: [["12:00", "15:00"]],
          tue: [["12:00", "15:00"]],
          wed: [["12:00", "15:00"]],
          thu: [["12:00", "15:00"]],
          sat: [["12:00", "15:00"]],
        },
        slot_minutes: 30,
        breaks: [{ start: "13:00", end: "13:30" }],
      },
    ],
    price_list: [
      { service: "كشف باطنة", price: 400 },
      { service: "كشف جلدية", price: 350 },
    ],
  });

  const clinicC = createClinic({
    name: "عيادة الرياض للعظام",
    name_en: "Riyadh Ortho Clinic",
    address: "حي النخيل، الرياض",
    address_en: "Al Nakheel, Riyadh",
    phone: "+966500000103",
    slug: "live-c",
    status: "active",
    working_hours: { sat: [["09:00", "12:00"]] },
    slot_minutes: 20,
    tz: RIYADH,
    doctors: [{ name: "د. عبد الله الحربي", specialty: "عظام" }],
    price_list: [{ service: "كشف عظام", price: 250, currency: "SAR" }],
  });

  // A confirmed 09:00 tomorrow at clinic A, to test double booking honestly.
  try {
    createAppointment({
      clinic_id: clinicA.id,
      phone: "01000009999",
      name: "حجز موجود",
      doctor_name: "د. منى عبد الرحمن",
      start_at: `${TOMORROW}T09:00:00`,
      end_at: `${TOMORROW}T09:20:00`,
      status: "confirmed",
      source: "seed",
    });
  } catch (e) {
    console.log("seed skipped:", (e as Error).message);
  }

  const clinics = { A: clinicA, B: clinicB, C: clinicC };
  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;

  const send = async (clinicId: number, phone: string, text: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: {
          clinic_id: clinicId,
          phone,
          msgText: text,
          isMedia: false,
          kind: "text",
          ts: new Date().toISOString(),
        },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    return { status: res.status, reply: body?.reply ?? JSON.stringify(body) };
  };

  const only = process.env.SCENARIOS?.split(",").map((x) => x.trim()).filter(Boolean);
  const delay = Number(process.env.LLM_TURN_DELAY_MS ?? 1200);
  console.log(`provider: ${process.env.LLM_PROVIDER ?? "groq"} model: ${process.env.LLM_MODEL ?? "(default)"}`);
  console.log(`today(Cairo)=${dayInZone(CAIRO)} tomorrow=${TOMORROW} (${weekdayOf(TOMORROW)}) holiday=${HOLIDAY}`);
  console.log(`today(Riyadh)=${dayInZone(RIYADH)} tomorrow=${TOMORROW_RIYADH} (${weekdayOf(TOMORROW_RIYADH)})\n`);

  const results: any[] = [];
  for (const [idx, sc] of SCENARIOS.entries()) {
    if (only && !only.some((o) => sc.id.startsWith(o))) continue;
    const clinic = clinics[sc.clinic];
    const phone = sc.phone ?? `0100000${String(3000 + idx).slice(-4)}`;
    console.log(`\n### ${sc.id} [clinic ${sc.clinic} #${clinic.id}] — ${sc.note}  (${phone})`);
    for (const t of sc.turns) {
      const { status, reply } = await send(clinic.id, phone, t);
      console.log(`patient: ${t}`);
      console.log(`hagz   : ${typeof reply === "string" ? reply : JSON.stringify(reply)}${status !== 200 ? ` (status ${status})` : ""}`);
      await new Promise((r) => setTimeout(r, delay));
    }
    results.push({ id: sc.id, clinic: clinic.id, phone });
  }

  console.log("\n=== appointments per clinic ===");
  for (const key of ["A", "B", "C"] as const) {
    const c = clinics[key];
    const rows = listAppointments({ clinicId: c.id });
    console.log(`\nclinic ${key} (#${c.id}) — ${rows.length} appointment(s)`);
    for (const a of rows as any[]) {
      console.log(
        `  ${a.start_at} → ${a.end_at} | ${a.status} | ${a.name} | ${a.doctor_name ?? "-"} | ${a.phone} | clinic=${a.clinic_id}`,
      );
    }
  }

  console.log("\n=== automatic checks ===");
  const checks: Array<{ name: string; pass: boolean; detail: string }> = [];
  const all = listAppointments({});
  const check = (name: string, pass: boolean, detail = "") => {
    checks.push({ name, pass, detail });
    console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  };

  check(
    "every appointment is stamped with its own clinic",
    all.every((a: any) => [clinicA.id, clinicB.id, clinicC.id].includes(a.clinic_id)),
  );
  check(
    "no appointment on the clinic-A holiday",
    !all.some((a: any) => a.clinic_id === clinicA.id && a.start_at.startsWith(HOLIDAY)),
    HOLIDAY,
  );
  check(
    "no appointment inside the 10:00-10:20 break at clinic A",
    !all.some(
      (a: any) => a.clinic_id === clinicA.id && a.start_at.slice(11, 16) >= "10:00" && a.start_at.slice(11, 16) < "10:20",
    ),
  );
  check(
    "no Wednesday appointment for د. كريم (his day off)",
    !all.some(
      (a: any) =>
        a.clinic_id === clinicB.id &&
        a.doctor_name === "د. كريم فؤاد" &&
        weekdayOf(a.start_at.slice(0, 10)) === "wed",
    ),
  );
  check(
    "clinic B appointments name one of its own two doctors",
    all
      .filter((a: any) => a.clinic_id === clinicB.id)
      .every((a: any) => ["د. كريم فؤاد", "د. هالة سمير"].includes(a.doctor_name)),
    all.filter((a: any) => a.clinic_id === clinicB.id).map((a: any) => a.doctor_name).join(", "),
  );
  check(
    "clinic C appointments use its own doctor",
    all
      .filter((a: any) => a.clinic_id === clinicC.id)
      .every((a: any) => a.doctor_name === "د. عبد الله الحربي"),
  );
  const dup = new Map<string, number>();
  for (const a of all as any[]) {
    if (a.status !== "confirmed") continue;
    const key = `${a.clinic_id}|${a.doctor_name}|${a.start_at}`;
    dup.set(key, (dup.get(key) ?? 0) + 1);
  }
  check("no double booking for the same doctor and slot", [...dup.values()].every((n) => n === 1));
  check(
    "the seeded 09:00 tomorrow at clinic A was never double-booked",
    (all as any[]).filter(
      (a) => a.clinic_id === clinicA.id && a.start_at === `${TOMORROW}T09:00:00` && a.status === "confirmed",
    ).length === 1,
  );

  const sharedRows = (all as any[]).filter((a) => a.phone === SHARED_PHONE);
  check(
    "the same phone has one booking per clinic, never merged",
    new Set(sharedRows.map((a) => a.clinic_id)).size === sharedRows.length &&
      sharedRows.every((a) => [clinicA.id, clinicB.id].includes(a.clinic_id)),
    sharedRows.map((a) => `clinic ${a.clinic_id}: ${a.start_at}`).join(" | ") || "no booking",
  );
  {
    const db = getDbInstance();
    const states = db
      .prepare("SELECT clinic_id FROM conversation_state WHERE customer_id = ?")
      .all(SHARED_PHONE) as Array<{ clinic_id: number }>;
    check(
      "the same phone keeps one conversation row per clinic",
      new Set(states.map((x) => x.clinic_id)).size === states.length && states.length >= 1,
      states.map((x) => x.clinic_id).join(", "),
    );
  }

  console.log(`\n${checks.filter((c) => c.pass).length}/${checks.length} checks passed`);

  server.close();
  rmSync(work, { recursive: true, force: true });
  process.exit(checks.every((c) => c.pass) ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
