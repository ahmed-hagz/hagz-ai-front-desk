/**
 * The same patient, the same slot, twice (2026-12-10).
 *
 * A patient who says "book 9:00", gets it, then says "also book 9:00" must not end up with two rows
 * for one chair. Prints what the data layer actually does, for the same phone and for a second
 * patient asking for the same slot.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "dbl-")), "db.sqlite");
const { getDbInstance } = await import("../services/engine/src/db.js");
const { createClinic, bootstrapClinic } = await import("../services/engine/src/db/clinic.js");
const { createAppointment, listAppointments } = await import("../services/engine/src/db/appointment.js");

getDbInstance();
bootstrapClinic();
const c = createClinic({
  name: "عيادة التكرار",
  address: "شارع ١",
  phone: "+201000000010",
  slug: "double",
  status: "active",
  working_hours: { sat: [["09:00", "14:00"]] },
  slot_minutes: 20,
  tz: "Africa/Cairo",
  doctors: [{ name: "د. منى" }],
} as any);

const base = {
  clinic_id: c.id,
  name: "سامح",
  phone: "01000000001",
  doctor_name: "د. منى",
  start_at: "2036-08-09T09:00:00",
  end_at: "2036-08-09T09:20:00",
  status: "confirmed" as const,
  source: "whatsapp" as const,
};

const tryBook = (label: string, input: Record<string, unknown>) => {
  try {
    const a = createAppointment(input as any);
    console.log(`${label}: BOOKED ${a.id.slice(0, 8)} ${a.phone} ${a.start_at}`);
  } catch (e) {
    console.log(`${label}: REFUSED ${(e as Error).name}: ${(e as Error).message}`);
  }
};

tryBook("same patient, same slot", base);
tryBook("same patient, same slot again", base);
tryBook("different patient, same slot", { ...base, phone: "01000000002", name: "هدى" });
tryBook("same patient, 10 minutes later", { ...base, start_at: "2036-08-09T09:10:00", end_at: "2036-08-09T09:30:00" });

const rows = listAppointments({ clinicId: c.id });
console.log("rows for the day:", rows.length);
for (const r of rows) console.log(` - ${r.phone} ${r.name} ${r.start_at} ${r.status}`);
process.exit(0);
