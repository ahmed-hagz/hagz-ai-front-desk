/**
 * Live: the pain row count, and the sensitive-teeth question (2026-12-14).
 *
 * Two of the three items that were blocked on the key. Run on the real model:
 *   1. A pain message must write exactly ONE urgent row for the clinic (it wrote two).
 *   2. "Do you treat sensitive teeth?" must write NO urgent row and still answer the question.
 *
 * Usage:
 *   LLM_API_KEY=... LLM_PROVIDER=groq LLM_MODEL=openai/gpt-oss-120b npx tsx scripts/live-three.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-three-"));
process.env.DB_PATH = path.join(work, "three.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "three-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PAIN: Array<[string, string]> = [
  ["ar", "عندي ألم في الضرس"],
  ["ar", "ضرسي بيعورني"],
  ["ar", "ضرسي وجعان"],
];
const SENSITIVE: Array<[string, string]> = [
  ["ar", "بتعالجوا حساسية الأسنان؟"],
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
    return String(body?.reply ?? JSON.stringify(body));
  };
  /** Rows by kind: an urgent alert and a staff handoff are different things. */
  const rowsFor = (phone: string) => {
    // The urgent alert is a notification row with detail reason urgent_symptom (the row kind is
    // "skipped"); everything else is a staff handoff or a plain record.
    const rows = getDbInstance()
      .prepare(
        `SELECT kind, CASE WHEN detail LIKE '%urgent_symptom%' THEN 'urgent' ELSE 'other' END AS bucket, COUNT(*) AS n
           FROM notification WHERE clinic_id = ? AND phone = ? GROUP BY kind, bucket`,
      )
      .all(clinic.id, phone.replace(/@.*$/, "")) as Array<{ kind: string; bucket: string; n: number }>;
    const urgent = rows.filter((r) => r.bucket === "urgent").reduce((a, r) => a + r.n, 0);
    const other = rows.filter((r) => r.bucket !== "urgent").reduce((a, r) => a + r.n, 0);
    const by = Object.fromEntries(rows.map((r) => [`${r.kind}:${r.bucket}`, r.n]));
    return { urgent, handoff: other, by };
  };

  const model = `${process.env.LLM_PROVIDER ?? "?"} / ${process.env.LLM_MODEL ?? "(default)"}`;
  console.log(`model: ${model}\n`);

  // ONE_CASE="pain:1" / "sensitive:2" runs a single case, so a slow provider can be driven a case
  // per call instead of one long process.
  const oneCase = process.env.ONE_CASE ?? "";
  const wanted = (group: string, idx: number) => !oneCase || oneCase === `${group}:${idx}`;

  let i = 0;
  let painOk = 0;
  let painRan = 0;
  for (const [, text] of PAIN) {
    i += 1;
    if (!wanted("pain", i)) continue;
    painRan += 1;
    const phone = `+20100000${String(9400 + i)}`;
    const reply = await say(phone, text);
    const rows = rowsFor(phone);
    const offers = /(?:أحجزلك|أقرب ميعاد|book|appointment)/iu.test(reply);
    const ok = rows.urgent === 1 && offers;
    if (ok) painOk += 1;
    console.log(`[pain] ${text} → urgent=${rows.urgent} handoff=${rows.handoff} ${JSON.stringify(rows.by)} offer=${offers} ${ok ? "OK" : rows.urgent > 1 ? "TOO MANY ROWS" : "MISS"} | ${reply.slice(0, 120)}`);
    await sleep(Number(process.env.LIVE_PACE_MS ?? 25000));
  }

  let quietOk = 0;
  let quietRan = 0;
  for (const [, text] of SENSITIVE) {
    i += 1;
    if (!wanted("sensitive", i - PAIN.length)) continue;
    quietRan += 1;
    const phone = `+20100000${String(9500 + i)}`;
    const reply = await say(phone, text);
    const rows = rowsFor(phone);
    const answered = reply.trim().length > 25 && !/^(?:أهلاً|السلام|hello|hi)\b/iu.test(reply.trim());
    const ok = rows.urgent === 0 && answered;
    if (ok) quietOk += 1;
    console.log(
      `[sensitive] ${text} → urgent=${rows.urgent} handoff=${rows.handoff} answered=${answered} ${ok ? "OK" : rows.urgent > 0 ? "FALSE URGENT" : "NO ANSWER"} | ${reply.slice(0, 140)}`,
    );
    await sleep(Number(process.env.LIVE_PACE_MS ?? 25000));
  }

  console.log(`\nPAIN: ${painOk}/${painRan} wrote exactly one urgent row and offered an appointment`);
  console.log(`SENSITIVE: ${quietOk}/${quietRan} wrote no urgent row and answered the question`);
  server.close();
}

await main();
process.exit(0);
