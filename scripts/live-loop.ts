/** Live check: the six-yes name loop must end at the clinic (2026-12-13). Real provider. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-loop-"));
process.env.DB_PATH = path.join(work, "loop.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "loop-token";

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
    getDbInstance().prepare("SELECT name, start_at, status FROM appointment WHERE phone LIKE ?").all(`%${phone.replace(/\D/g, "")}%`);
  const notes = () =>
    (getDbInstance().prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinic.id) as { n: number }).n;

  // A. a real name still books, in English
  {
    const phone = "+201000008001";
    console.log("\n### A. English booking with a real name");
    let reply = await say(phone, "I want to book");
    console.log(`patient: I want to book\nhagz   : ${reply}`);
    await sleep(5000);
    const time = (reply.match(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i)?.[0] ?? "1:00 PM").toUpperCase();
    reply = await say(phone, time);
    console.log(`patient: ${time}\nhagz   : ${reply}`);
    await sleep(5000);
    reply = await say(phone, "yes");
    console.log(`patient: yes\nhagz   : ${reply}`);
    await sleep(5000);
    reply = await say(phone, "Ahmed");
    console.log(`patient: Ahmed\nhagz   : ${reply}`);
    const written = rows(phone) as unknown[];
    console.log(`DB: ${written.length} appointment(s) ${JSON.stringify(written)}`);
    console.log(written.length > 0 ? "A: BOOKED" : "A: NOT BOOKED");
  }

  // B. the six-yes loop must end at the clinic
  {
    const phone = "+201000008002";
    console.log("\n### B. six yeses with no name");
    const before = notes();
    let reply = await say(phone, "I want to book");
    console.log(`patient: I want to book\nhagz   : ${reply}`);
    await sleep(5000);
    const time = (reply.match(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i)?.[0] ?? "2:00 PM").toUpperCase();
    reply = await say(phone, time);
    console.log(`patient: ${time}\nhagz   : ${reply}`);
    for (let i = 1; i <= 6; i += 1) {
      await sleep(5000);
      reply = await say(phone, "yes");
      console.log(`patient: yes (${i})\nhagz   : ${reply}`);
    }
    const after = notes();
    const written = rows(phone) as unknown[];
    console.log(`rows added: ${after - before}; appointments: ${written.length}`);
    const handedOff = /passed your (?:question|message) to the clinic team|someone will get back/i.test(reply);
    console.log(handedOff && after > before ? "B: HANDED OFF WITH A ROW" : "B: STILL LOOPING");
  }

  server.close();
}

main().catch((err) => {
  console.error("loop live check failed:", err);
  process.exitCode = 1;
});
