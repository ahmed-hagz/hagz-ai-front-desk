/**
 * Talk to the bot from your own machine, with no WhatsApp and no server (2026-12-14).
 *
 * It creates a throwaway database with one demo clinic, then you type as a patient and read the
 * replies. Nothing leaves your computer except the model call itself.
 *
 *   npx tsx scripts/chat.ts
 *
 * Type a line, press Enter, read the answer. Type "خروج" or Ctrl+C to stop.
 * Use --keep to keep the database between runs (so a conversation continues).
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { config } from "dotenv";

config();

const keep = process.argv.includes("--keep");
// A fixed path lets one conversation continue across separate runs (a relay), with CHAT_DB to name it.
const dbPath = process.env.CHAT_DB
  ? path.resolve(process.env.CHAT_DB)
  : keep
    ? path.resolve(".chat-db", "chat.db")
    : path.join(mkdtempSync(path.join(tmpdir(), "hagz-chat-")), "chat.db");
process.env.DB_PATH = dbPath;
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "chat-local-token";

if (!process.env.LLM_API_KEY) {
  console.error("\nمحتاج مفتاح الموديل في ملف .env  (LLM_API_KEY=...)\nSet LLM_API_KEY in .env first.\n");
  process.exit(2);
}

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
getDbInstance();
// Reuse the same clinic row on every run, or the conversation state (keyed by clinic) is lost.
const existingClinic = getDbInstance()
  .prepare("SELECT id FROM clinic WHERE name = ?")
  .get("عيادة النور") as { id?: number } | undefined;
const clinic: any = existingClinic?.id ? { id: existingClinic.id } : upsertClinic({
  name: "عيادة النور",
  address: "شارع الجمهورية، الفيوم",
  address_en: "Gomhoreya Street, Fayoum",
  phone: "+201000000000",
  working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = [["09:00", "22:00"]]), acc), {}),
  slot_minutes: 30,
  tz: "Africa/Cairo",
  services: [
    { name: "كشف", price: 300 },
    { name: "حشو", price: 700 },
    { name: "تنظيف", price: 500 },
  ],
  price_list: [
    { service: "كشف", price: 300, currency: "EGP" },
    { service: "حشو", price: 700, currency: "EGP" },
    { service: "تنظيف", price: 500, currency: "EGP" },
  ],
  doctors: [{ name: "د. سامي", specialty: "باطنة" }],
} as any);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;
const phone = "+201000000000";

console.log(`\nعيادة النور — تقدر تتكلم مع البوت هنا زي مريض.  (model: ${process.env.LLM_PROVIDER ?? "?"} / ${process.env.LLM_MODEL ?? "default"})`);
console.log(`Clinic demo ready. Type as a patient; type "خروج" to stop.\n`);

const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "👤 " });

const ask = async (text: string) => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    console.log(`🏥 ${body?.reply ?? JSON.stringify(body)}\n`);
  } catch (err) {
    console.log(`(failed: ${(err as Error).message})\n`);
  }
};

// Piped input (a script of patient lines) runs straight through; a terminal gets the prompt loop.
if (!process.stdin.isTTY) {
  const lines = readFileSync(0, "utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line === "خروج" || line.toLowerCase() === "exit") break;
    console.log(`👤 ${line}`);
    await ask(line);
  }
  server.close();
  process.exit(0);
}

rl.prompt();
rl.on("line", async (line) => {
  const text = line.trim();
  if (!text) return rl.prompt();
  if (text === "خروج" || text.toLowerCase() === "exit") {
    rl.close();
    server.close();
    process.exit(0);
  }
  await ask(text);
  rl.prompt();
});
