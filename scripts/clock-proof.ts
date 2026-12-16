/** End-to-end proof that the patient's own time is accepted (2026-12-13). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-clock-"));
process.env.DB_PATH = path.join(work, "c.db");
process.env.INTERNAL_API_TOKEN = "clock-proof-token";
process.env.LLM_API_KEY = "stub";
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { appointmentTime } = await import("../services/engine/src/flows.js");
  const clinic: any = upsertClinic({
    name: "عيادة الساعة",
    address: "شارع 1",
    phone: "+201000000321",
    working_hours: DAYS.reduce((a: any, d) => ((a[d] = [["09:00", "22:00"]]), a), {}),
    slot_minutes: 10,
    tz: "Africa/Cairo",
    services: [{ name: "كشف" }],
    price_list: [{ service: "كشف", price: 200, currency: "EGP" }],
    doctors: [{ name: "د. سلمى", specialty: "باطنة" }],
  } as any);

  // The stub proposes the slot the patient's own words name, the shape the real model returns,
  // so the invented-slot guard is the only thing under test.
  const llm = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", () => {
      let last = "";
      try {
        const p = JSON.parse(body);
        last = String((p.messages ?? []).filter((m: any) => m.role === "user").at(-1)?.content ?? "");
      } catch {}
      const t = appointmentTime(last);
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
      const day = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const h24 = t ? (t.period === "pm" && t.hour < 12 ? t.hour + 12 : t.hour) : 10;
      const hh = String(h24).padStart(2, "0");
      const mm = String(t?.minute ?? 0).padStart(2, "0");
      const endMin = h24 * 60 + (t?.minute ?? 0) + 10;
      const eh = String(Math.floor(endMin / 60)).padStart(2, "0");
      const em = String(endMin % 60).padStart(2, "0");
      const slot = t ? { start_at: `${day}T${hh}:${mm}:00`, end_at: `${day}T${eh}:${em}:00` } : null;
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.9,
        action: slot ? "book-something" : "reply",
        patient_name: null,
        slot,
        reply: "تمام.",
        reason: "كشف",
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", () => r()));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;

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
    const b: any = await res.json().catch(() => ({}));
    return String(b?.reply ?? JSON.stringify(b));
  };

  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const phrases = ["بكرة الساعة ٦ المغرب", "بكرة الساعة ١٠:٣٠", "بكرة الساعة ٦ مساءً", "tomorrow at 10.30"];
  let refused = 0;
  let run = 0;
  for (const p of phrases) {
    for (let i = 0; i < 3; i++) {
      run += 1;
      const phone = `20100070${String(run).padStart(4, "0")}`;
      await say(phone, "عايز أحجز");
      const out = await say(phone, p);
      const bad = /مش من اللي عرضته|not one I offered|مش هقدر أحجز|I can't book that|مش متاح|isn't available|not available/i.test(out);
      if (bad) refused += 1;
      const booked = listAppointments({ clinicId: clinic.id }).filter((a: any) => a.phone === phone);
      console.log(`${bad ? "REFUSED" : booked.length ? "booked" : "NO-BOOKING"}  ${p}  ->  ${booked.map((a: any) => a.start_at).join(",") || out}`);
    }
  }
  console.log(`refused ${refused} of ${phrases.length * 3}`);
  server.close();
  llm.close();
  process.exit(refused === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
