/**
 * a05 — a slot the bot itself offered must be accepted when the patient names it (2026-12-09).
 *
 * Live transcript that started this: the bot offered «9:00، 9:30، 10:00» for tomorrow, the patient
 * answered «خليها 9 الصبح», and the bot replied «لسه محتاج تحدد الساعة اللي تناسبك من المواعيد
 * المتاحة». The time was resolved against *today*, which had already passed, so no slot matched and
 * the flow re-asked for a time it had just offered. The day the patient chose has to travel with the
 * conversation.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// A test must never open the clinic's real database: without this the suite writes db/hagz.db
// into the tree, and on an install where DB_PATH is unset that is the live clinic file.
const work = mkdtempSync(path.join(tmpdir(), "afd-time-carry-"));
process.env.DB_PATH = path.join(work, "time-carry.db");
after(() => rmSync(work, { recursive: true, force: true }));

import { carriedRequestDay, detectTimeInquiry } from "../src/server.js";
import { getDbInstance } from "../src/db.js";
import { upsertClinic } from "../src/db/clinic.js";

// 2026-12-09 22:20 in Cairo (UTC+2) — the moment of the live failure.
const NOW_MS = Date.parse("2026-12-09T20:20:00Z");
const TOMORROW = "2026-12-10";

const HOURS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].reduce<Record<string, string[][]>>(
  (acc, d) => {
    acc[d] = [["09:00", "14:00"], ["17:00", "21:00"]];
    return acc;
  },
  {},
);

function clinic() {
  getDbInstance();
  return upsertClinic({
    name: "عيادة النور للأسنان",
    address: "١٢ شارع الجيش، القاهرة",
    phone: "+20227355555",
    working_hours: HOURS,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان" }],
    price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
  } as any);
}

test("the day the patient chose travels to the next turn", () => {
  const msgs = [
    { role: "user", content: "عايز أحجز كشف بكرة" },
    { role: "assistant", content: "أقرب مواعيد متاحة يوم 2026-12-10: 9:00 صباحاً، 9:30 صباحاً" },
    { role: "user", content: "خليها 9 الصبح" },
  ];
  assert.equal(carriedRequestDay(msgs, "Africa/Cairo", new Date(NOW_MS)), TOMORROW);
});

test("a message that names its own day wins", () => {
  const msgs = [
    { role: "user", content: "عايز أحجز بكرة" },
    { role: "user", content: "لا خليها النهاردة" },
  ];
  assert.equal(carriedRequestDay(msgs, "Africa/Cairo", new Date(NOW_MS)), "2026-12-09");
});

test("no day anywhere means no carried day", () => {
  assert.equal(carriedRequestDay([{ role: "user", content: "الكشف بكام؟" }], "Africa/Cairo", new Date(NOW_MS)), null);
});

test("«خليها 9 الصبح» resolves to the offered slot on the carried day", () => {
  const c = clinic();
  const withCarry = detectTimeInquiry("خليها 9 الصبح", c, "Africa/Cairo", "ar", TOMORROW, NOW_MS);
  assert.ok(withCarry, "a named time must produce schedule guidance");
  assert.match(withCarry!, new RegExp(`${TOMORROW}T09:00:00`), withCarry ?? "");
  assert.doesNotMatch(withCarry!, /مغلق|خارج ساعات العمل|CLOSED/i);
});

test("without the carried day the same message misses, which is the bug", () => {
  const c = clinic();
  const withoutCarry = detectTimeInquiry("خليها 9 الصبح", c, "Africa/Cairo", "ar", null, NOW_MS);
  // 9:00 today is in the past at 22:20, so nothing matches: this is what the patient saw.
  assert.ok(
    withoutCarry === null || !new RegExp(`${TOMORROW}T09:00:00`).test(withoutCarry),
    withoutCarry ?? "null",
  );
});
