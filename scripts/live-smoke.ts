/**
 * Live smoke test — drives the real conversation pipeline against a real LLM.
 *
 * Unlike the test suite (which uses a stub), this calls the provider configured in
 * LLM_BASE_URL / LLM_API_KEY, so it shows what a patient would actually receive.
 * It runs on a throwaway SQLite file and a fictional clinic: no real data is involved.
 *
 * Usage:
 *   LLM_API_KEY=gsk_... npx tsx scripts/live-smoke.ts
 *   LLM_API_KEY=gsk_... LLM_MODEL=openai/gpt-oss-20b npx tsx scripts/live-smoke.ts
 *
 * Nothing is sent to WhatsApp. It prints the transcript and the appointments created.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-live-"));
process.env.DB_PATH = path.join(work, "live.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN ?? "live-smoke-token";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set. Run: LLM_API_KEY=... npx tsx scripts/live-smoke.ts");
  process.exit(2);
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WINDOW = [["09:00", "18:00"]];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const { createApp } = await import("../services/engine/src/server.js");

  upsertClinic({
    name: "عيادة تجريبية",
    address: "شارع تجريبي 1",
    working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = WINDOW), acc), {}),
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });

  const app = createApp();
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const phone = "01000000000";

  const send = async (text: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": process.env.INTERNAL_API_TOKEN! },
      body: JSON.stringify({
        type: "message.created",
        payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    return { status: res.status, body };
  };

  const turns = [
    "السلام عليكم",
    "عايز أحجز موعد عند دكتور الأسنان",
    "بكرة الصبح",
    "اسمي محمد، ورقمي 01000000000",
    "أيوه أكد",
    "خليني 9:20 بكرة",
  ];

  console.log(`model: ${process.env.LLM_MODEL ?? "(default)"}  base: ${process.env.LLM_BASE_URL ?? "(default)"}\n`);

  for (const t of turns) {
    const { status, body } = await send(t);
    const reply = body?.reply ?? body?.message ?? JSON.stringify(body);
    console.log(`patient: ${t}`);
    console.log(`hagz   : ${typeof reply === "string" ? reply : JSON.stringify(reply)}`);
    if (status !== 200) console.log(`  (status ${status})`);
    console.log("");
    await new Promise((r) => setTimeout(r, Number(process.env.LLM_TURN_DELAY_MS ?? 500)));
  }

  const appts = listAppointments({});
  console.log(`appointments created: ${appts.length}`);
  for (const a of appts) console.log(`  #${a.id} ${(a as any).start_at ?? (a as any).starts_at} → ${(a as any).end_at ?? ""} ${a.status} name=${(a as any).patient_name ?? ""}`);

  server.close();
  rmSync(work, { recursive: true, force: true });
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
