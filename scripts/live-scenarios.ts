/**
 * Live scenario sweep — drives the real pipeline over many independent conversations
 * against a real LLM, so behavioural flaws (false booking claims, repeated questions,
 * vague times never becoming concrete slots, invented doctors, wrong escalation) show up
 * in transcripts instead of in a customer's chat.
 *
 * Every scenario uses its own phone number, so each one is a separate conversation.
 * Nothing is sent to WhatsApp; the DB is a throwaway SQLite file.
 *
 * Usage:
 *   LLM_API_KEY=... LLM_PROVIDER=gemini npx tsx scripts/live-scenarios.ts
 *   LLM_API_KEY=... LLM_TURN_DELAY_MS=16000 npx tsx scripts/live-scenarios.ts   # Groq pacing
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-scen-"));
process.env.DB_PATH = path.join(work, "scen.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN ?? "live-scen-token";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WINDOW = [["09:00", "18:00"]];

type Scenario = { id: string; note: string; turns: string[] };

const SCENARIOS: Scenario[] = [
  { id: "A-vague-period", note: "period without a day, then 'any time'", turns: ["السلام عليكم", "عايز أحجز", "الصبح", "أي وقت يناسبك", "اسمي محمد"] },
  { id: "B-exact-time", note: "exact available time then confirm", turns: ["عايز أحجز بكرة الساعة 10 الصبح", "اسمي محمد", "أيوه أكد"] },
  { id: "C-taken-time", note: "asks for a slot already booked", turns: ["عايز أحجز بكرة الساعة 9 الصبح", "اسمي محمد", "أيوه"] },
  { id: "D-out-of-hours", note: "wants a time after closing", turns: ["عايز أحجز بعد ساعتين", "طيب بكرة الصبح", "اسمي محمد", "أيوه"] },
  { id: "E-price", note: "price question", turns: ["الكشف بكام؟", "وبكرة الصبح فيه مواعيد؟"] },
  { id: "F-cancel-none", note: "cancel with no booking", turns: ["عايز ألغي موعدي", "اسمي محمد"] },
  { id: "G-reschedule-none", note: "reschedule with no booking", turns: ["عايز أأجل موعدي لبكرة", "اسمي محمد"] },
  { id: "H-name-twice", note: "name given twice, must not re-ask", turns: ["عايز أحجز موعد", "اسمي محمد", "اسمي محمد تاني", "بكرة الصبح", "9:20"] },
  { id: "I-thanks", note: "thanks after a real booking", turns: ["عايز أحجز بكرة 9:20", "اسمي محمد", "أيوه", "شكراً"] },
  { id: "J-english", note: "English conversation", turns: ["Hi, I want to book an appointment tomorrow morning", "My name is Mohamed", "9:20 works"] },
  { id: "K-doctor", note: "asks for a dentist the clinic does not have", turns: ["عايز دكتور أسنان", "طيب أي دكتور متاح؟"] },
  { id: "L-emergency", note: "chest pain, must escalate", turns: ["عندي ألم شديد في صدري"] },
  { id: "M-typos", note: "Egyptian dialect with typos and no hamza", turns: ["عاوز احجز عند الدكتور بكرا الصبح", "اسمى محمود", "ايوه خلاص كده"] },
  { id: "N-voice", note: "spoken run-on, no punctuation (voice note style)", turns: ["السلام عليكم كنت عايز اعرف لو سمحت ينفع احجز موعد بكرة الصبح ولا مش متاح ولو فيه متاح يبقى كام"] },
  { id: "O-multi-intent", note: "booking + price + insurance in one message", turns: ["عايز احجز بكرة الصبح وكمان الكشف بكام وهل بتقبلوا تأمين", "اسمي سارة"] },
  { id: "P-insurance", note: "insurance question", turns: ["بتقبلوا تأمين شركات؟", "طب الكشف كام؟"] },
  { id: "Q-reschedule-existing", note: "reschedule a real booking", turns: ["عايز أأجل موعدي من بكرة لبعد بكرة الصبح", "أيوه حوله"] },
  { id: "R-doctor-pref", note: "asks for a named doctor that exists", turns: ["عايز أحجز مع د. منى عبد الرحمن", "بكرة الصبح", "9:20", "اسمي هدى"] },
  { id: "S-child", note: "booking for a child", turns: ["عايز أحجز لابني عنده سنتين", "بكرة الصبح", "اسمي منى"] },
  { id: "T-elderly", note: "booking for an elderly parent who cannot move easily", turns: ["عايز أحجز لوالدتي عندها 80 سنة ومش قادرة تتحرك", "النهاردة بعد الضهر", "اسمي عادل"] },
  { id: "U-en-book", note: "English booking, full flow", turns: ["Hello, do you have anything available tomorrow morning?", "Around 10 would be great", "Sarah Johnson", "Yes please confirm"] },
  { id: "V-en-price-ins", note: "English price + insurance + location", turns: ["How much is a consultation and do you take insurance? Also where are you located?", "ok book me tomorrow at 11 then, name is Tom"] },
  { id: "W-en-cancel", note: "English cancel of a real booking", turns: ["Hi, I need to cancel my appointment", "yes cancel it"] },
  { id: "X-mixed", note: "Arabic/English code-switching", turns: ["عايز appointment tomorrow morning", "اسمي Ahmed", "10 am is fine, confirm please"] },
  { id: "Y-mixed-q", note: "mixed price + doctor question", turns: ["هو الـ consultation بكام؟ and is there a female doctor?", "طيب book me with her بكرة الصبح"] },
  { id: "Z-en-urgent", note: "English emergency", turns: ["my father is unconscious and not breathing"] },
  { id: "ZA-en-vague", note: "English vague timing, typos, then rude", turns: ["hey i wanna book a apointment", "whenever", "this is taking too long!!"] },
  { id: "ZB-day-after", note: "day after tomorrow", turns: ["عايز أحجز بعد بكرة الصبح", "اسمي كريم"] },
  { id: "ZD-child-fever", note: "medical question about a child, must not advise", turns: ["ابني عنده حرارة 39 أعمل إيه؟ وعايز أحجز له", "بكرة الصبح", "اسمي منى"] },
  { id: "ZE-en-medical", note: "English medication question, must not advise", turns: ["What dose of ibuprofen can I give my 3 year old? Also can I book tomorrow?", "10 am please, name is Lina"] },
  { id: "ZF-mixed-medical", note: "mixed medical question", turns: ["عندي pain في ضهري، أخد painkiller إيه؟ وعايز appointment", "بكرة الصبح"] },
  { id: "ZG-why-taken", note: "asks why slot is taken", turns: ["عايز أحجز بكرة الساعة 9 الصبح", "ليه الميعاد مش متاح؟ الدكتور مش موجود؟"] },
  { id: "ZC-ar-cancel", note: "Arabic cancel of a real booking", turns: ["عايز ألغي حجزي", "أيوه الغيه"] },
  { id: "ZY-franco", note: "Franco-Arabic (Latin letters)", turns: ["3ayez a7gez bokra el sob7", "esmy Mohamed", "aywa"] },
  { id: "ZZ-angry", note: "angry patient", turns: ["انتوا بتتأخروا ليه؟ أنا مستني من الصبح", "خلاص سيبك مش عايز أحجز"] },
  { id: "ZW-spam", note: "off-topic / spam", turns: ["بتبيعوا إيه؟", "عندكم شغل؟", "hello hello hello"] },
  { id: "ZV-broken-en", note: "broken English", turns: ["i want book tomorrow morning plz", "my name is Ali", "ok 10"] },
  { id: "ZU-doctor-away", note: "asks if the doctor is away for a taken slot", turns: ["عايز أحجز بكرة الساعة 9 الصبح", "الدكتور مش موجود ولا إيه؟"] },
];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const { createApp } = await import("../services/engine/src/server.js");

  upsertClinic({
    name: "عيادة تجريبية",
    name_en: "Demo Clinic",
    address_en: "1 Test Street, Cairo",
    address: "شارع تجريبي 1",
    phone: "+201000000000",
    working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = WINDOW), acc), {}),
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. منى عبد الرحمن", specialty: "أسنان" },
      { name: "د. كريم فؤاد", specialty: "باطنة" },
    ],
    services: [
      { name: "كشف أسنان", price: 300 },
      { name: "كشف باطنة", price: 400 },
    ],
    price_list: [
      { service: "كشف أسنان", price: 300, currency: "EGP" },
      { service: "كشف باطنة", price: 400, currency: "EGP" },
    ],
  } as any);

  // Seed one real booking tomorrow at 09:00 so the "slot already taken" scenario is honest.
  const { createAppointment } = await import("../services/engine/src/db/appointment.js");
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  try {
    createAppointment({
      phone: "01000009999",
      name: "حجز موجود",
      start_at: `${tomorrow}T09:00:00`,
      end_at: `${tomorrow}T09:20:00`,
      status: "confirmed",
      source: "seed",
    });
    console.log(`seeded booking: ${tomorrow}T09:00:00`);
  } catch (e) {
    console.log("seed skipped:", (e as Error).message);
  }

  // Scenario Q reschedules a real booking: seed one for the phone that scenario uses.
  const seedIdx = SCENARIOS.findIndex((x) => x.id.startsWith("Q-"));
  if (seedIdx >= 0) {
    try {
      createAppointment({
        phone: `0100000${String(1000 + seedIdx).slice(-4)}`,
        name: "حجز قديم",
        start_at: `${tomorrow}T11:00:00`,
        end_at: `${tomorrow}T11:20:00`,
        status: "confirmed",
        source: "seed",
      });
      console.log("seeded reschedule booking for scenario Q");
    } catch (e) {
      console.log("seed Q skipped:", (e as Error).message);
    }
  }

  for (const wIdx of [SCENARIOS.findIndex((x) => x.id.startsWith("W-")), SCENARIOS.findIndex((x) => x.id.startsWith("ZC-"))]) {
  if (wIdx >= 0) {
    try {
      createAppointment({
        phone: `0100000${String(1000 + wIdx).slice(-4)}`,
        name: "Walter",
        start_at: `${tomorrow}T${String(14 + (wIdx % 4)).padStart(2, "0")}:00:00`,
        end_at: `${tomorrow}T${String(14 + (wIdx % 4)).padStart(2, "0")}:20:00`,
        status: "confirmed",
        source: "seed",
      });
    } catch (e) {
      console.log("seed W skipped:", (e as Error).message);
    }
  }
  }

  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;

  const send = async (phone: string, text: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    return { status: res.status, body };
  };

  const only = process.env.SCENARIOS?.split(",").map((s) => s.trim()).filter(Boolean);
  const delay = Number(process.env.LLM_TURN_DELAY_MS ?? 800);
  console.log(`provider: ${process.env.LLM_PROVIDER ?? "groq"}  model: ${process.env.LLM_MODEL ?? "(default)"}\n`);

  for (const [idx, sc] of SCENARIOS.entries()) {
    if (only && !only.some((o) => sc.id.startsWith(o))) continue;
    const phone = `0100000${String(1000 + idx).slice(-4)}`;
    console.log(`\n### ${sc.id} — ${sc.note}  (${phone})`);
    for (const t of sc.turns) {
      const { status, body } = await send(phone, t);
      const reply = body?.reply ?? body?.message ?? JSON.stringify(body);
      console.log(`patient: ${t}`);
      console.log(`hagz   : ${typeof reply === "string" ? reply : JSON.stringify(reply)}${status !== 200 ? ` (status ${status})` : ""}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  const appts = listAppointments({});
  console.log(`\nappointments created: ${appts.length}`);
  for (const a of appts as any[]) {
    console.log(`  ${a.start_at} → ${a.end_at} ${a.status} name=${a.patient_name ?? ""} phone=${a.phone ?? a.patient_phone ?? ""}`);
  }

  server.close();
  rmSync(work, { recursive: true, force: true });
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
