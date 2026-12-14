/** Manual English pass against the real provider (2026-12-13). Prints the model's own replies. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-en-"));
process.env.DB_PATH = path.join(work, "en.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "en-pass-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const clinic: any = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000123",
    working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = d === "fri" ? [] : [["09:00", "18:00"]]), acc), {}),
    slot_minutes: 20,
    tz: "Africa/Cairo",
    services: [{ name: "كشف" }, { name: "تنظيف أسنان" }],
    price_list: [{ service: "كشف", price: 200, currency: "EGP" }, { service: "تنظيف أسنان", price: 600, currency: "EGP" }],
    doctors: [{ name: "د. سلمى", specialty: "باطنة" }],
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

  const scenarios: Array<[string, string[]]> = [
    ["greeting", ["Hi, good morning"]],
    ["price", ["How much is a checkup?"]],
    ["insurance", ["Do you take insurance?"]],
    ["hours", ["What time do you open?"]],
    ["address", ["Where exactly are you?"]],
    ["booking", ["I'd like to book a checkup tomorrow at 10 please", "My name is Sara Ali", "Yes, confirm"]],
    ["reschedule", ["I want to move my appointment to the day after tomorrow at 11", "yes"]],
    ["cancel", ["Please cancel my appointment", "yes"]],
    ["annoyed", ["I've been waiting for a reply for an hour, this is ridiculous"]],
    ["confused", ["sorry what? i dont understand what you mean"]],
    ["broken", ["helo i want book apointment tomorow plz"]],
    ["doctor", ["Who is the doctor there? Is she good?"]],
  ];

  const part = process.argv[2] ?? "all";
  const half = Math.ceil(scenarios.length / 2);
  const chosen = part === "1" ? scenarios.slice(0, half) : part === "2" ? scenarios.slice(half) : scenarios;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let i = part === "2" ? half : 0;
  for (const [name, turns] of chosen) {
    const phone = `+201000005${String(100 + i++)}`;
    console.log(`\n### ${name}`);
    for (const t of turns) {
      await sleep(5000);
      const reply = await say(phone, t);
      console.log(`patient: ${t}`);
      console.log(`hagz   : ${reply}`);
      if (/passed your message to the clinic team|someone will get back to you here/i.test(reply)) {
        console.log("!! provider failure, not a model reply - stopping");
        server.close();
        process.exit(3);
      }
    }
  }
  server.close();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
