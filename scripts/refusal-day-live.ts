/** Live repro of the refusal day-loss, exactly as the verifier ran it (2026-12-13). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-refday-"));
process.env.DB_PATH = path.join(work, "rd.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "refday-token";
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createAppointment } = await import("../services/engine/src/db/appointment.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const clinic: any = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000789",
    working_hours: DAYS.reduce((a: any, d) => ((a[d] = [["09:00", "21:00"]]), a), {}),
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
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
    const b: any = await res.json().catch(() => ({}));
    return String(b?.reply ?? JSON.stringify(b));
  };
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const HANDOFF = /passed your message to the clinic team|بعتّ رسالتك لفريق العيادة/i;

  // Patient A holds tomorrow 09:30, so B's request is refused for a real reason.
  createAppointment({
    clinic_id: clinic.id,
    phone: "20100090001",
    name: "منى",
    start_at: `${tomorrow}T09:30:00`,
    end_at: `${tomorrow}T10:00:00`,
    status: "confirmed",
    source: "whatsapp",
  } as any);

  for (const [lang, opener, phrase] of [
    ["ar", "عايز أحجز", "بكرة الساعة ٩:٣٠"],
    ["en", "I want to book", "tomorrow at 10.30"],
  ] as Array<[string, string, string]>) {
    const phone = lang === "ar" ? "20100090002" : "20100090003";
    console.log(`\n### ${lang}: ${phrase}`);
    const offer = await say(phone, opener);
    console.log(`offer   : ${offer}`);
    await sleep(12000);
    const out = await say(phone, phrase);
    console.log(`refusal : ${out}`);
    console.log(`handoff : ${HANDOFF.test(out) ? "YES - discard" : "no"}`);
  }
  server.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
