/**
 * A request for details is answered with the clinic, not with a slot list (2026-12-17 live).
 *
 * On the live number the patient wrote «عاوز اعرف التفاصيل عشان احجز» and got
 * «السبت 19 ديسمبر عندي 9:00 صباحاً، 9:20 صباحاً، 9:40 صباحاً. أنهي وقت يناسبك؟» — the booking verb
 * at the end of the sentence was read as the whole message. He asked what the clinic offers before
 * booking and was handed a menu of times.
 */
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import request from "supertest";
import type { Express } from "express";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-details-"));
process.env.DB_PATH = path.join(work, "details.db");
const TOKEN = "details-internal-token-0123456789ab";
process.env.INTERNAL_API_TOKEN = TOKEN;

let app: Express;
let clinic: Clinic;
let phoneSeq = 0;

before(() => {
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الفيوم",
    address: "٢٤ شارع التحرير، الفيوم",
    phone: "+201128681205",
    slug: "details",
    status: "active",
    working_hours: {
      sat: [["09:00", "21:00"]],
      sun: [["09:00", "21:00"]],
      mon: [["09:00", "21:00"]],
      tue: [["09:00", "21:00"]],
      wed: [["09:00", "21:00"]],
      thu: [["09:00", "21:00"]],
    },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سارة", specialty: "باطنة" }],
    services: [{ name: "كشف" }, { name: "حشو" }],
    price_list: [
      { service: "كشف", price: 200 },
      { service: "حشو", price: 500 },
    ],
  });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

/** One patient turn through the real app, the way WhatsApp delivers it. */
async function say(msgText: string): Promise<string> {
  phoneSeq += 1;
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: {
        clinic_id: clinic.id,
        phone: `+2010000009${String(phoneSeq).padStart(2, "0")}`,
        msgText,
        isMedia: false,
        kind: "text",
        ts: new Date().toISOString(),
      },
    });
  assert.equal(res.status, 200);
  return String(res.body?.reply ?? "");
}

test("«عاوز اعرف التفاصيل عشان احجز» gets the clinic, not a slot menu", async () => {
  const reply = await say("عاوز اعرف التفاصيل عشان احجز");
  assert.match(reply, /الخدمات/, "the services are named");
  assert.match(reply, /كشف/, "the service the clinic actually lists");
  assert.match(reply, /200 جنيه/, "the price on file, in the clinic's own words");
  assert.match(reply, /د\. سارة/, "the doctor");
  assert.match(reply, /التحرير/, "the address on file");
  assert.doesNotMatch(reply, /أنهي وقت يناسبك/, "never a menu of times as the answer to a question");
  assert.doesNotMatch(reply, /عندي \d/, "no slot ladder in the reply");
});

test("a plain booking request still offers times", async () => {
  const reply = await say("عايز أحجز");
  assert.match(reply, /أنهي وقت يناسبك|أحجزلك|ينفع وقت/, "the booking path is untouched");
  assert.doesNotMatch(reply, /الخدمات/, "and it is not answered as a details request");
});

test("a details request that names a day is still a booking request", async () => {
  const reply = await say("عايز أعرف التفاصيل وأحجز يوم السبت");
  assert.match(reply, /أنهي وقت يناسبك|أحجزلك|عندي \d|مفيش/, "a named day keeps the booking path");
});
