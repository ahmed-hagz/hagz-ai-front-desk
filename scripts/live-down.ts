/**
 * Live check (2026-12-13): the model is down (this environment's provider is failing, which is the
 * real condition), and a booking request that names a time must still be served by the engine.
 *
 *   npx tsx scripts/live-down.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-down-"));
process.env.DB_PATH = path.join(work, "down.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "down-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RUNS: Array<{ lang: "ar" | "en"; phone: string; lines: string[]; book: boolean }> = [
  { lang: "ar", phone: "+201000009401", lines: ["عايز أحجز بكرة الساعة ٦ المغرب", "أحمد"], book: true },
  { lang: "ar", phone: "+201000009402", lines: ["عايز أحجز بكرة الساعة ٦ المغرب", "سارة"], book: true },
  { lang: "en", phone: "+201000009403", lines: ["I want to book tomorrow at 5:30 PM", "Ahmed"], book: true },
  { lang: "en", phone: "+201000009404", lines: ["I want to book tomorrow at 5:30 PM", "Mona"], book: true },
  // A question while the model is down still reaches staff.
  { lang: "ar", phone: "+201000009405", lines: ["العيادة فاتحة امتى؟"], book: false },
  { lang: "en", phone: "+201000009406", lines: ["Do you take insurance?"], book: false },
];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");

  const clinicFor = (n: number) =>
    upsertClinic({
      name: `El Shifa Clinic ${n}`,
      address: "12 El Geish Street, Cairo",
      phone: `+20100000015${n}`,
      slug: `el-shifa-down-${n}`,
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
  const say = async (clinicId: number, phone: string, text: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    return String(body?.reply ?? "");
  };

  let ok = 0;
  let n = 0;
  for (const run of RUNS) {
    n += 1;
    const clinic: any = clinicFor(n);
    let last = "";
    for (const line of run.lines) {
      last = await say(clinic.id, run.phone, line);
      await sleep(400);
    }
    if (run.book) {
      const mine = listAppointments({ clinicId: clinic.id }).filter((a) => String(a.phone).includes(run.phone.slice(-9)));
      const booked = mine.length === 1;
      if (booked) ok += 1;
      console.log(
        `[${run.lang}] ${run.lines[0]} → ${booked ? `BOOKED ${mine[0].start_at} ${mine[0].name}` : `MISS "${last.replace(/\s+/g, " ").slice(0, 120)}"`}`,
      );
    } else {
      const handed = /(?:clinic team|فريق العيادة)/iu.test(last);
      if (handed) ok += 1;
      console.log(`[${run.lang}] question → ${handed ? "HANDED TO STAFF" : "NOT HANDED"} "${last.replace(/\s+/g, " ").slice(0, 100)}"`);
    }
    await sleep(400);
  }
  console.log(`\nMODEL DOWN: ${ok}/${RUNS.length} (four booking requests served by the engine, two questions handed to staff)`);
  server.close();
}

main().catch((err) => {
  console.error("live down check failed:", err);
  process.exitCode = 1;
});
