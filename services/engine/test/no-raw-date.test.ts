/**
 * No patient may be shown a raw calendar date (2026-12-10).
 *
 * The bot printed «2026-08-08» in the booking confirmation, the cancel confirmation, the
 * reschedule confirmation, the expired-appointment notice and the closed-day answer. Ahmed's
 * call: a patient reads «السبت 8 أغسطس». This guard makes it impossible to creep back in: a
 * template literal in the engine may not interpolate a sliced date, and the reply builders the
 * engine owns are rendered here and scanned for the pattern.
 *
 * Staff and portal paths are excluded explicitly (a CSV file name is not a patient message),
 * never by loosening the pattern.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { dateLabel } from "../src/dateLabel.js";
import { Conversation } from "../src/conversation.js";
import { ensureConfirmationDetails } from "../src/confirmation.js";
import { closedDayReply } from "../src/flows.js";
import { type LlmReply } from "../src/llm.js";

const ISO = /\d{4}-\d{2}-\d{2}/;
const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "../src");

/** Interpolating a sliced date into a string is how the machine date reached a patient. */
const INTERPOLATED_DATE = /\$\{[^}]*\.slice\(\s*0\s*,\s*10\s*\)/;

test("no engine source interpolates a raw sliced date into a message", () => {
  const offenders: string[] = [];
  for (const file of readdirSync(SRC).filter((f) => f.endsWith(".ts"))) {
    const lines = readFileSync(path.join(SRC, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!INTERPOLATED_DATE.test(line)) return;
      // Explicit exclusion: a download file name is a staff artifact, not a patient message.
      if (line.includes("filename")) return;
      offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `raw sliced dates interpolated into strings:\n${offenders.join("\n")}`);
});

test("dateLabel never emits a raw date", () => {
  for (const lang of ["ar", "en"] as const) {
    for (const d of ["2026-08-08T09:00:00", "2026-01-01T00:00:00", "2027-03-15T12:00:00"]) {
      assert.ok(!ISO.test(dateLabel(d, lang)), `${lang} label for ${d}`);
    }
  }
});

test("every reply builder the engine owns renders a readable date", async () => {
  const slot = { start_at: "2026-08-08T09:00:00", end_at: "2026-08-08T09:20:00" };
  const c = new Conversation({
    llm: async () =>
      ({ intent: "book", confidence: 0.95, action: "book-something", reply: "تمام", slot, reason: null } as LlmReply),
    patientNamedTime: () => false,
  });
  await c.handle("عايز أحجز بكرة الصبح");
  const confirm = await c.handle("اسمي سامح");
  assert.ok(!ISO.test(confirm.reply), `confirm question: ${confirm.reply}`);

  const appt = { start_at: "2026-08-08T09:00:00", doctor_name: "د. منى", price: 400, service: "كشف" } as any;
  const clinic = { name: "عيادة", address: "شارع ١٢", address_en: "12 Street", price_list: [] } as any;
  const details = ensureConfirmationDetails("تم الحجز", appt, clinic, "ar");
  assert.ok(!ISO.test(details), `booking details: ${details}`);

  const closed = closedDayReply(
    { name: "عيادة", address: "شارع ١٢", tz: "Africa/Cairo", slot_minutes: 20, working_hours: { sat: [["09:00", "14:00"]] }, doctors: [] } as any,
    "2026-08-07",
    null,
    "ar",
    { now: new Date("2026-08-06T00:00:00Z") },
  );
  assert.ok(closed && !ISO.test(closed), `closed-day answer: ${closed}`);
});

test('a provider ISO date in a booking confirmation is replaced from the saved appointment', () => {
  const appt = {start_at:'2026-12-18T09:20:00',doctor_name:null,reason:null} as any;
  const clinic = {tz:'Africa/Cairo',address:'',price_list:[]} as any;
  const reply = ensureConfirmationDetails('تم حجز موعدك الساعة 9:20 صباحاً (2026-12-20)',appt,clinic,'ar');
  assert.doesNotMatch(reply,ISO);
  assert.match(reply,/الجمعة 18 ديسمبر/);
});
