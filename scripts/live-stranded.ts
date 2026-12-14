/**
 * Live check (2026-12-13): the stranded name shape, forced.
 *
 * The model rarely produces the wording that stranded the patient ("...is available." with no
 * question), so this harness answers that one turn with the verbatim wording from the live failure
 * and lets the real model serve every other turn. Everything else is real: the engine, the database,
 * the clinic, the provider. Six runs per language, one clinic per run.
 *
 *   LANG=ar npx tsx scripts/live-stranded.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-stranded-"));
process.env.DB_PATH = path.join(work, "stranded.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "stranded-token";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LANG = (process.env.LANG_TARGET ?? "ar") as "ar" | "en";
const RUNS = Number(process.env.RUNS ?? "6");

const SCRIPT: Record<"ar" | "en", { open: string; time: string; names: string[] }> = {
  ar: { open: "عايز أحجز بكرة", time: "خليها 6 المغرب", names: ["محمود", "سارة", "هدى", "كريم", "نور", "يوسف"] },
  en: { open: "I want to book tomorrow", time: "6 pm", names: ["Ahmed", "Mona", "Sara", "Omar", "Dina", "Ali"] },
};

/** The verbatim stranded wording from the live failure: availability affirmed, nothing asked. */
const STRANDED_REPLY: Record<"ar" | "en", string> = {
  ar: "الساعة 6:00 مساءً غداً متاح.",
  en: "Monday 14 December at 6:00 PM is available.",
};

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const { DEFAULT_LLM_BASE } = await import("../services/engine/src/llm.js");

  const realBase = (process.env.LLM_REAL_BASE || DEFAULT_LLM_BASE).replace(/\/+$/, "");
  const clinicFor = (n: number) =>
    upsertClinic({
      name: `El Shifa Clinic ${n}`,
      address: "12 El Geish Street, Cairo",
      phone: `+20100000014${n}`,
      slug: `el-shifa-st-${n}`,
      working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = [["09:00", "21:00"]]), acc), {}),
      slot_minutes: 30,
      tz: "Africa/Cairo",
      services: [{ name: "كشف", price: 400 }],
      price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
      doctors: [{ name: "Dr. Mona", specialty: "internal" }],
    } as any);

  // A pass-through model endpoint that answers the affirm turn itself.
  let stubHits = 0;
  const proxy: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let lastUser = "";
      try {
        const body = JSON.parse(raw || "{}");
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        lastUser = String([...msgs].reverse().find((m: any) => m?.role === "user")?.content ?? "");
      } catch {
        // forwarded as-is below
      }
      if (process.env.LIST === "1" && lastUser.includes(SCRIPT[LANG].open)) {
        stubHits += 1;
        const content = JSON.stringify({
          intent: "book",
          confidence: 0.95,
          action: "reply",
          patient_name: null,
          doctor_name: null,
          slot: null,
          reason: null,
          reply:
            LANG === "ar"
              ? "أقرب مواعيد متاحة بكرة: 2:00 مساءً، 2:30 مساءً، 3:00 مساءً."
              : "The nearest open times tomorrow are 2:00 PM, 2:30 PM and 3:00 PM.",
        });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
        return;
      }
      if (lastUser.includes(SCRIPT[LANG].time)) {
        stubHits += 1;
        const content = JSON.stringify({
          intent: "book",
          confidence: 0.95,
          action: "reply",
          patient_name: null,
          doctor_name: null,
          slot: null,
          reason: null,
          reply: STRANDED_REPLY[LANG],
        });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
        return;
      }
      try {
        const upstream = await fetch(`${realBase}${req.url ?? ""}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(req.headers.authorization ? { authorization: String(req.headers.authorization) } : {}),
          },
          body: raw,
        });
        const text = await upstream.text();
        res.statusCode = upstream.status;
        res.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/json");
        res.end(text);
      } catch (err) {
        res.statusCode = 502;
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
      }
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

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

  let booked = 0;
  const misses: string[] = [];
  for (let i = 1; i <= RUNS; i += 1) {
    const clinic: any = clinicFor(i);
    const phone = `+2010000093${String(i).padStart(2, "0")}`;
    const name = SCRIPT[LANG].names[i - 1] ?? "Ahmed";
    const openReply = await say(clinic.id, phone, SCRIPT[LANG].open);
    const listMode = process.env.LIST === "1";
    const affirmed = listMode ? "(list)" : await say(clinic.id, phone, SCRIPT[LANG].time);
    const bare = process.env.BARE === "1";
    const nameTurn = await say(
      clinic.id,
      phone,
      bare ? name : LANG === "ar" ? `اسمي ${name}` : `my name is ${name}`,
    );
    const mine = listAppointments({ clinicId: clinic.id }).filter((a) => String(a.phone).includes(phone.slice(-9)));
    const ok = listMode ? mine.length === 0 && /(?:2:00|2:30|3:00|يناسبك|Which time)/u.test(nameTurn) : mine.length === 1;
    if (ok) booked += 1;
    else misses.push(`${phone}: ${nameTurn.replace(/\s+/g, " ").slice(0, 110)}`);
    console.log(
      `[${LANG} ${i}] offer="${openReply.replace(/\s+/g, " ").slice(0, 40)}" affirm="${affirmed.replace(/\s+/g, " ").slice(0, 40)}" name→${
        ok ? `BOOKED ${mine[0].start_at} ${mine[0].name}` : `MISS "${nameTurn.replace(/\s+/g, " ").slice(0, 100)}"`
      }`,
    );
    await sleep(600);
  }
  console.log(`\nSTRANDED ${LANG}${process.env.LIST === "1" ? " (list of openings)" : ""}: ${booked}/${RUNS} as expected (stub answered ${stubHits} turns)`);
  for (const m of misses) console.log(`  miss ${m}`);
  server.close();
  proxy.close();
}

main().catch((err) => {
  console.error("live stranded check failed:", err);
  process.exitCode = 1;
});
