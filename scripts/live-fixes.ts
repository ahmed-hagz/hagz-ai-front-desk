/** Live check for the two failures found on the real model (2026-12-13). Real provider, real DB. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { config } from "dotenv";
config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-livefix-"));
process.env.DB_PATH = path.join(work, "livefix.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "livefix-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");
  const { upsertKnowledgeBaseItem } = await import("../services/engine/src/db/knowledgeBase.js");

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
  upsertKnowledgeBaseItem({
    clinic_id: clinic.id,
    question_key: "parking",
    keywords: ["باركنج", "باركينج", "parking"],
    answer: "مفيش باركنج، بس فيه موقف جنب العيادة.",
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

  const appointments = (phone: string) => {
    const rows = getDbInstance()
      .prepare("SELECT id, name, start_at, status FROM appointment WHERE phone LIKE ? ORDER BY created_at DESC")
      .all(`%${phone.replace(/\D/g, "")}%`) as Array<{ id: string; name: string; start_at: string; status: string }>;
    return rows;
  };

  // ---- A. English booking through the name step -------------------------------------------
  {
    const phone = "+201000007001";
    const turns = ["I want to book"];
    console.log("\n### A. English booking (the verifier's shape)");
    let reply = "";
    for (const t of turns) {
      await sleep(5000);
      reply = await say(phone, t);
      console.log(`patient: ${t}`);
      console.log(`hagz   : ${reply}`);
    }
    // Pick the first offered time the reply names, otherwise 1:00 PM.
    const time = (reply.match(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i)?.[0] ?? "1:00 PM").toUpperCase();
    const follow = [time, "yes", "Ahmed"];
    for (const t of follow) {
      await sleep(5000);
      reply = await say(phone, t);
      console.log(`patient: ${t}`);
      console.log(`hagz   : ${reply}`);
      if (/passed your message to the clinic team|someone will get back to you here/i.test(reply)) {
        console.log("!! provider failure, not a model reply - stopping this scenario");
        break;
      }
      if (appointments(phone).length > 0 && /booked|confirmed/i.test(reply)) break;
    }
    const rows = appointments(phone);
    console.log(`DB: ${rows.length} appointment(s) ${JSON.stringify(rows)}`);
    console.log(rows.length > 0 ? "A: BOOKED" : "A: NOT BOOKED");
  }

  // ---- B. Arabic: parking question plus a booking request ---------------------------------
  {
    const phone = "+201000007002";
    console.log("\n### B. Arabic mixed message: parking + booking");
    await sleep(5000);
    let reply = await say(phone, "فيه باركنج؟ وعايز أحجز بكرة الساعة ١٠:٣٠");
    console.log(`patient: فيه باركنج؟ وعايز أحجز بكرة الساعة ١٠:٣٠`);
    console.log(`hagz   : ${reply}`);
    for (const t of ["أحمد", "أيوه"]) {
      await sleep(5000);
      reply = await say(phone, t);
      console.log(`patient: ${t}`);
      console.log(`hagz   : ${reply}`);
      if (/بعتّ سؤالك لفريق العيادة|مش مسجلة عندي/.test(reply) && appointments(phone).length > 0) break;
    }
    const rows = appointments(phone);
    console.log(`DB: ${rows.length} appointment(s) ${JSON.stringify(rows)}`);
    console.log(rows.length > 0 ? "B: BOOKED" : "B: NOT BOOKED");
  }

  server.close();
}

main().catch((err) => {
  console.error("live-fixes failed:", err);
  process.exitCode = 1;
});
