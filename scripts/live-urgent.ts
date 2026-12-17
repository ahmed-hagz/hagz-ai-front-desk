/** Live check: urgent messages reach the clinic and offer an appointment (2026-12-13). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-urgent-"));
process.env.DB_PATH = path.join(work, "urgent.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "urgent-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CASES: Array<[string, string]> = [
  ["ar", "ضرسي بيوجعني"],
  ["ar", "نازف من امبارح"],
  ["ar", "ضرسي بينزف"],
  ["ar", "سناني بتوجعني"],
  ["ar", "فيه ورم في وشي"],
  ["ar", "ضرسي مكسور"],
  ["ar", "عندي سخونية وحرارة"],
  ["en", "I broke my tooth"],
  ["en", "I'm in a lot of pain"],
  ["en", "my gum is bleeding"],
  ["en", "I have a fever"],
  ["en", "my tooth is bleeding"],
  ["en", "I knocked out my tooth"],
  // near-misses that must NOT fire
  ["ar", "وجعت رجلي في الجيم الشهر اللي فات"],
  ["en", "my friend has a toothache"],
  ["ar", "الكشف بكام؟"],
  ["en", "how much is a checkup?"],
  // Added 2026-12-13 (second pass): the pain phrasings that wrote no row, and the two messages that
  // were wrongly urgent.
  ["ar", "عندي ألم في الضرس"],
  ["ar", "ضرسي بيعورني"],
  ["ar", "ضرسي وجعان"],
  ["ar", "الميعاد بكام؟"],
  ["en", "I'm from Spain, do you take walk-ins?"],
  ["en", "Do you treat sensitive teeth?"],
];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");

  const clinic: any = upsertClinic({
    name: "عيادة الجمهورية",
    address: "١٢ شارع الجمهورية",
    address_en: "12 El Geish Street, Cairo",
    phone: "+201000000123",
    working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = [["09:00", "21:00"]]), acc), {}),
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
    doctors: [{ name: "د. سلمى", specialty: "باطنة" }],
  } as any);

  const onlyNew = process.env.URGENT_NEW === "1";
  if (onlyNew) CASES.splice(0, CASES.length - 6);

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
  const rowsFor = (phone: string) =>
    (getDbInstance()
      .prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ? AND phone = ?")
      .get(clinic.id, phone.replace(/@.*$/, "")) as { n: number }).n;

  let i = 0;
  let urgentPass = 0;
  let urgentTotal = 0;
  let quietPass = 0;
  let quietTotal = 0;
  for (const [lang, text] of CASES) {
    i += 1;
    const phone = `+20100000${String(9000 + i)}`;
    const reply = await say(phone, text);
    const rows = rowsFor(phone);
    const offers = /(?:أحجزلك|أقرب ميعاد|book|appointment)/iu.test(reply);
    const isNearMiss = text.includes("الشهر اللي فات") || text.includes("my friend") || text.includes("بكام") || text.includes("how much") || text.includes("Spain") || text.includes("sensitive teeth") || text.includes("الميعاد");
    if (isNearMiss) {
      quietTotal += 1;
      if (rows === 0) quietPass += 1;
      console.log(`[quiet] ${text} → rows=${rows} ${rows === 0 ? "OK" : "FALSE URGENT"}`);
    } else {
      urgentTotal += 1;
      const ok = rows >= 1 && offers;
      if (ok) urgentPass += 1;
      console.log(`[urgent] ${text} → rows=${rows} offer=${offers} ${ok ? "OK" : "MISS"} | ${reply.slice(0, 110)}`);
    }
    await sleep(4000);
  }
  console.log(`\nURGENT: ${urgentPass}/${urgentTotal} reach the clinic with an offer; QUIET: ${quietPass}/${quietTotal} stay quiet`);
  server.close();
}

main().catch((err) => {
  console.error("urgent live check failed:", err);
  process.exitCode = 1;
});
