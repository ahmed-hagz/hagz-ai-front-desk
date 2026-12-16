/** Live check (2026-12-13): the turn that marks a no-show acknowledges, offers a rebook, and never
 *  says there is no booking on file. Real provider, real database, appointment in the past. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-noshow-"));
process.env.DB_PATH = path.join(work, "noshow.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "noshow-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RUNS: Array<{ lang: "ar" | "en"; phone: string; text: string }> = [
  { lang: "ar", phone: "+201000009201", text: "أنا مش هقدر أجي" },
  { lang: "ar", phone: "+201000009202", text: "معلش مش هقدر أحضر" },
  { lang: "en", phone: "+201000009203", text: "I couldn't make it" },
  { lang: "en", phone: "+201000009204", text: "sorry I can't come" },
  { lang: "ar", phone: "+201000009205", text: "مش جيت امبارح" },
  { lang: "en", phone: "+201000009206", text: "I didn't come yesterday" },
];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");
  const { createAppointment, getActiveAppointmentByPhone } = await import("../services/engine/src/db/appointment.js");

  const clinicFor = (n: number) =>
    upsertClinic({
      name: `El Shifa Clinic ${n}`,
      address: "12 El Geish Street, Cairo",
      phone: `+20100000013${n}`,
      slug: `el-shifa-ns-${n}`,
      working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = [["09:00", "21:00"]]), acc), {}),
      slot_minutes: 30,
      tz: "Africa/Cairo",
      services: [{ name: "كشف", price: 400 }],
      price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
      doctors: [{ name: "Dr. Mona", specialty: "internal" }],
    } as any);

  getDbInstance();
  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;

  let pass = 0;
  let n = 0;
  for (const run of RUNS) {
    n += 1;
    const clinic: any = clinicFor(n);
    // Yesterday, same clock time: the appointment has already passed.
    const when = new Date(Date.now() - 26 * 3600_000).toISOString().slice(0, 19);
    const appt = createAppointment({
      clinic_id: clinic.id,
      phone: run.phone,
      name: run.lang === "en" ? "Mona" : "منى",
      start_at: when,
      end_at: when,
      doctor_name: "Dr. Mona",
      reason: "كشف",
      status: "confirmed",
      source: "whatsapp",
    } as any);

    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: { clinic_id: clinic.id, phone: run.phone, msgText: run.text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    const reply = String(body?.reply ?? "");
    const after = getActiveAppointmentByPhone(run.phone, clinic.id);
    // An appointment marked no_show is no longer "active", so the row is read straight from the table.
    const row = getDbInstance()
      .prepare("SELECT attendance_status FROM appointment WHERE id = ?")
      .get((appt as any).id) as { attendance_status?: string } | undefined;
    const marked = String(row?.attendance_status ?? (after as any)?.attendance ?? "") === "no_show";
    const saysNoBooking = /(?:no booking on file|there is no appointment|مفيش موعد على الرقم|مفيش حجز على الرقم)/iu.test(reply);
    const offers = run.lang === "en" ? /(?:book|new appointment|new time)/iu.test(reply) : /(?:أحجزلك|ميعاد جديد|احجزلك)/u.test(reply);
    const ok = marked && offers && !saysNoBooking;
    if (ok) pass += 1;
    console.log(
      `[${run.lang}] ${run.text} → marked=${marked} offers=${offers} saysNoBooking=${saysNoBooking} ${ok ? "OK" : "FAIL"} | ${reply.replace(/\s+/g, " ").slice(0, 150)}`,
    );
    await sleep(1000);
    void appt;
  }
  console.log(`\nNO-SHOW TURN: ${pass}/${RUNS.length} acknowledge, offer a rebook, and never deny the booking`);
  server.close();
}

main().catch((err) => {
  console.error("live no-show check failed:", err);
  process.exitCode = 1;
});
