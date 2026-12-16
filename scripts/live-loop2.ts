/** Live check: name-first, yes-then-name, name on the fourth ask, handoff-then-name (2026-12-13). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-loop2-"));
process.env.DB_PATH = path.join(work, "loop2.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "loop2-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");

  const clinic: any = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000123",
    working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = [["09:00", "21:00"]]), acc), {}),
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
    doctors: [{ name: "Dr. Mona", specialty: "internal" }],
  } as any);

  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const say = async (phone: string, text: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({ type: "message.created", payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } }),
    });
    const body: any = await res.json().catch(() => ({}));
    return String(body?.reply ?? JSON.stringify(body));
  };
  const rows = (phone: string) =>
    getDbInstance().prepare("SELECT name, start_at FROM appointment WHERE phone LIKE ?").all(`%${phone.replace(/\D/g, "")}%`) as Array<{ name: string; start_at: string }>;
  const notes = () =>
    (getDbInstance().prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinic.id) as { n: number }).n;

  const start = async (phone: string) => {
    const offer = await say(phone, "I want to book");
    const time = (offer.match(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i)?.[0] ?? "1:00 PM").toUpperCase();
    await sleep(5000);
    const ask = await say(phone, time);
    return { time, ask };
  };

  // A. name first, no yes
  {
    const phone = "+201000009001";
    console.log("\n### A. name first");
    const { time, ask } = await start(phone);
    console.log(`patient: ${time}\nhagz   : ${ask}`);
    await sleep(5000);
    const out = await say(phone, "Ahmed");
    console.log(`patient: Ahmed\nhagz   : ${out}`);
    const r = rows(phone);
    console.log(`DB: ${JSON.stringify(r)}`);
    console.log(r.length ? "A: BOOKED" : "A: NOT BOOKED");
  }

  // B. yes then name
  {
    const phone = "+201000009002";
    console.log("\n### B. yes then name");
    const { time, ask } = await start(phone);
    console.log(`patient: ${time}\nhagz   : ${ask}`);
    await sleep(5000);
    let out = await say(phone, "yes");
    console.log(`patient: yes\nhagz   : ${out}`);
    await sleep(5000);
    out = await say(phone, "Ahmed");
    console.log(`patient: Ahmed\nhagz   : ${out}`);
    const r = rows(phone);
    console.log(`DB: ${JSON.stringify(r)}`);
    console.log(r.length ? "B: BOOKED" : "B: NOT BOOKED");
  }

  // C. handoff after four asks, then the name
  {
    const phone = "+201000009003";
    console.log("\n### C. handoff then name");
    const { time, ask } = await start(phone);
    console.log(`patient: ${time}\nhagz   : ${ask}`);
    const before = notes();
    for (let i = 1; i <= 4; i += 1) {
      await sleep(5000);
      const out = await say(phone, "yes");
      console.log(`patient: yes (${i})\nhagz   : ${out}`);
    }
    const afterHandoff = notes();
    await sleep(5000);
    const out = await say(phone, "Ahmed");
    console.log(`patient: Ahmed\nhagz   : ${out}`);
    const r = rows(phone);
    console.log(`DB: ${JSON.stringify(r)}; rows added ${afterHandoff - before}`);
    console.log(r.length ? "C: BOOKED AFTER HANDOFF" : "C: STUCK AFTER HANDOFF");
  }

  server.close();
}

main().catch((err) => {
  console.error("loop2 live check failed:", err);
  process.exitCode = 1;
});
