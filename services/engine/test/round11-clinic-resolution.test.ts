/** Inbound patient events fail closed without an explicitly resolved clinic. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r11clinic-"));
process.env.DB_PATH = path.join(work, "r11clinic.db");
process.env.PORTAL_SESSION_SECRET = "r11-test-secret-0123456789abcdef0123456789ab";
delete process.env.LLM_API_KEY;

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const TOKEN = "r11-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;

let app: Express;

function event(body: Record<string, unknown>) {
  return request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { phone: "+201000000901", msgText: "عايز أحجز", isMedia: false, kind: "text", ts: new Date().toISOString(), ...body },
    });
}

function stateRows(phone: string) {
  // conversation_state.customer_id is the patient's phone key, not a customer row id.
  return getDbInstance()
    .prepare("SELECT clinic_id, state FROM conversation_state WHERE customer_id LIKE ?")
    .all(`%${phone.replace(/^\+/, "")}%`) as Array<{ clinic_id: number; state: string }>;
}

before(() => {
  getDbInstance();
  app = createApp();
  // The one clinic of this install, with an id that is not 1 — exactly the install the old
  // getClinic() (= clinic 1) could not serve.
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO clinic (id, name, address, phone, slug, status, working_hours, slot_minutes, tz, doctors, services, price_list, holidays, breaks)
     VALUES (7, ?, ?, ?, ?, 'active', ?, 20, 'Africa/Cairo', ?, '[]', '[]', '[]', '[]')`,
  ).run(
    "عيادة السابعة",
    "شارع ٧",
    "+201000000900",
    "r11-seven",
    JSON.stringify({ sat: [["09:00", "14:00"]], sun: [["09:00", "14:00"]], mon: [["09:00", "14:00"]] }),
    JSON.stringify([{ name: "د. سبعة", specialty: "عام" }]),
  );
  assert.equal(
    (getDbInstance().prepare("SELECT COUNT(*) AS n FROM clinic").get() as { n: number }).n,
    1,
    "exactly one clinic",
  );
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a clinic-less event is refused even with exactly one clinic", async () => {
  const phone = "+201000000911";
  const res = await event({ phone });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "clinic_id required");
  assert.equal(stateRows(phone).length, 0);
  const routed = await event({ phone, clinic_id: 7 });
  assert.equal(routed.status, 200);
  assert.equal(stateRows(phone)[0]?.clinic_id, 7);
});

test("a message stamped with a clinic id that does not exist is refused, and writes nothing", async () => {
  const before = (getDbInstance().prepare("SELECT COUNT(*) AS n FROM conversation_state").get() as { n: number }).n;
  const res = await event({ clinic_id: 999, phone: "+201000000912" });
  assert.equal(res.status, 400, `expected a refusal, got ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.error, "clinic_id unknown", "the error names the problem");
  assert.equal(res.body?.reply, undefined, "no bot reply is produced");

  assert.equal(stateRows("201000000912").length, 0, "no conversation state is written for that phone");
  const after = (getDbInstance().prepare("SELECT COUNT(*) AS n FROM conversation_state").get() as { n: number }).n;
  assert.equal(after, before, "nothing at all was written");
  const logged = getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM message_log WHERE phone LIKE ?")
    .get("%201000000912%") as { n: number };
  assert.equal(logged.n, 0, "no message log row under any clinic");
});

test("with two clinics a clinic-less message is still refused, and a known clinic still serves", async () => {
  createClinic({
    name: "عيادة تانية",
    address: "شارع ٨",
    phone: "+201000000902",
    slug: "r11-second",
    status: "active",
    working_hours: { sat: [["09:00", "14:00"]] },
    tz: "Africa/Cairo",
  });

  const missing = await event({ phone: "+201000000913" });
  assert.equal(missing.status, 400, "no clinic named, more than one exists");
  assert.equal(missing.body?.error, "clinic_id required");

  const unknown = await event({ clinic_id: 999, phone: "+201000000914" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body?.error, "clinic_id unknown");

  const ok = await event({ clinic_id: 7, phone: "+201000000915" });
  assert.equal(ok.status, 200, `a stamped, existing clinic still serves: ${JSON.stringify(ok.body)}`);
  const rows = stateRows("201000000915");
  assert.equal(rows[0]?.clinic_id, 7, "the conversation belongs to the clinic it was stamped with");
});
