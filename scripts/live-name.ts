/** Live check (2026-12-13): a name given after a time is on the table must book, in both languages,
 *  whatever the model's wording was on the turn before it. Real provider, real database. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-name-"));
process.env.DB_PATH = path.join(work, "name.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "name-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RUNS: Array<{ lang: "ar" | "en"; phone: string; lines: string[] }> = [
  { lang: "ar", phone: "+201000009101", lines: ["عايز أحجز بكرة", "خليها 6 المغرب", "اسمي محمود"] },
  { lang: "ar", phone: "+201000009102", lines: ["عايز أحجز بكرة", "خليها 6 المغرب", "اسمي سارة"] },
  { lang: "en", phone: "+201000009103", lines: ["I want to book tomorrow", "6 pm", "my name is Ahmed"] },
  { lang: "en", phone: "+201000009104", lines: ["I want to book tomorrow", "6 pm", "my name is Mona"] },
  { lang: "ar", phone: "+201000009105", lines: ["عايز أحجز بكرة", "خليها 6 المغرب", "اسمي هدى"] },
  { lang: "en", phone: "+201000009106", lines: ["I want to book tomorrow", "6 pm", "my name is Sara"] },
];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");

  // One clinic per run: the runs share a calendar, and a time booked by the run before it is gone,
  // which is what made the first version of this harness read as three misses.
  const clinicFor = (n: number) =>
    upsertClinic({
      name: `El Shifa Clinic ${n}`,
      address: "12 El Geish Street, Cairo",
      phone: `+20100000012${n}`,
      slug: `el-shifa-${n}`,
      working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = [["09:00", "21:00"]]), acc), {}),
      slot_minutes: 30,
      tz: "Africa/Cairo",
      services: [{ name: "كشف", price: 400 }],
      price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
      doctors: [{ name: "Dr. Mona", specialty: "internal" }],
    } as any);
  const clinic: any = clinicFor(0);

  getDbInstance();
  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const say = async (phone: string, text: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    return String(body?.reply ?? "");
  };

  let booked = 0;
  let strandedTotal = 0;
  let strandedBooked = 0;
  let askedTotal = 0;
  let clinicNo = 0;
  for (const run of RUNS) {
    Object.assign(clinic, clinicFor(++clinicNo));
    let last = "";
    let askedForName = false;
    for (const line of run.lines) {
      last = await say(run.phone, line);
      if (line === run.lines[1]) askedForName = /(?:اسم|name)/i.test(last);
      console.log(`  ${run.lang} < ${line} > ${last.replace(/\s+/g, " ").slice(0, 90)}`);
      await sleep(1200);
    }
    const mine = listAppointments({ clinicId: clinic.id }).filter((a) => String(a.phone).includes(run.phone.slice(-9)));
    const ok = mine.length === 1;
    if (!askedForName) strandedTotal += 1; else askedTotal += 1;
    if (ok) booked += 1;
    if (ok && !askedForName) strandedBooked += 1;
    console.log(
      `[${run.lang}] ${run.phone} → rows=${mine.length} ${ok ? "BOOKED" : "MISS"} ${
        ok ? `${mine[0].start_at} ${mine[0].name}` : `reply: ${last.replace(/\s+/g, " ").slice(0, 120)}`
      }`,
    );
    await sleep(1200);
  }
  console.log(`\nNAME TURN: ${booked}/${RUNS.length} booked; stranded shape (affirmation asked no name): ${strandedBooked}/${strandedTotal}; affirmation asked for the name: ${askedTotal}`);
  server.close();
}

main().catch((err) => {
  console.error("live name check failed:", err);
  process.exitCode = 1;
});
