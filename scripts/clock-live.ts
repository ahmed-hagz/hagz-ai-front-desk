/** Live check: does the real model + engine book the time the patient states? (2026-12-13) */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(), "hagz-clocklive-"));
process.env.DB_PATH = path.join(work, "cl.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "clock-live-token";
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

async function main() {
  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { createApp } = await import("../services/engine/src/server.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const clinic: any = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000456",
    working_hours: DAYS.reduce((a: any, d) => ((a[d] = [["09:00", "22:00"]]), a), {}),
    slot_minutes: 10,
    tz: "Africa/Cairo",
    services: [{ name: "كشف" }],
    price_list: [{ service: "كشف", price: 200, currency: "EGP" }],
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
    const b: any = await res.json().catch(() => ({}));
    return String(b?.reply ?? JSON.stringify(b));
  };

  const phrases = ["بكرة الساعة ٦ المغرب", "بكرة الساعة ١٠:٣٠", "بكرة الساعة ٦ مساءً", "tomorrow at 10.30"];
  let n = 0;
  for (const p of phrases) {
    n += 1;
    const phone = `20100080${String(n).padStart(4, "0")}`;
    const opener = /[a-z]/i.test(p) ? "I want to book" : "عايز أحجز";
    const first = await say(phone, opener);
    await new Promise((r) => setTimeout(r, 5000));
    const out = await say(phone, p);
    const booked = listAppointments({ clinicId: clinic.id }).filter((a: any) => a.phone === phone);
    const refused = /مش من اللي عرضته|not one I offered|مش هقدر أحجز|I can't book|مش متاح|isn't available/i.test(out);
    console.log(`\n### ${p}`);
    console.log(`opener: ${first}`);
    console.log(`patient: ${p}`);
    console.log(`hagz   : ${out}`);
    console.log(`booked : ${booked.map((a: any) => a.start_at).join(",") || "none"}${refused ? "  (REFUSED)" : ""}`);
  }
  server.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
