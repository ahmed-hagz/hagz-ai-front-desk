/**
 * Settings the portal saves, and what the bot is then told (2026-12-09, pass 2).
 *
 * Two things a clinic owner can save through the settings screen that used to hurt patients:
 *  - working hours whose closing time is before the opening time (22:00→02:00): the day then
 *    had no slots at all and the bot told every patient it was fully booked. The save is now
 *    rejected with a reason the owner can read.
 *  - a service whose price was left blank: the portal saves 0, and the auto-generated price
 *    answer in the clinic's own FAQ then told patients the visit costs nothing.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import { createUser } from "../src/db/user.js";
import { listKnowledgeBase } from "../src/db/knowledgeBase.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-settings-"));
process.env.DB_PATH = path.join(work, "settings.db");
process.env.PORTAL_SESSION_SECRET = "settings-secret-0123456789abcdef0123456789";

let app: ReturnType<typeof createApp>;
let clinic: Clinic;
let token: string;

before(() => {
  getDbInstance();
  bootstrapClinic();
  clinic = createClinic({
    name: "عيادة الإعدادات",
    address: "شارع ٧",
    phone: "+201000007777",
    slug: "settings-clinic",
    status: "active",
    working_hours: { sat: [["09:00", "17:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
  const owner = createUser({ clinic_id: clinic.id, email: "owner@settings.test", password: "secret123", role: "owner" });
  token = signPortalToken({ userId: owner.id, clinicId: clinic.id, email: owner.email, role: owner.role });
  app = createApp();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("hours that pass midnight are rejected with a readable reason, and nothing is saved", async () => {
  const res = await request(app)
    .post("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${token}`)
    .send({ working_hours: { sat: [["22:00", "02:00"]], sun: [["09:00", "17:00"]] } });
  assert.equal(res.status, 400);
  assert.match(String(res.body.error), /وقت الإغلاق|closing time/);
  const after = await request(app)
    .get("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${token}`);
  assert.deepEqual(after.body.working_hours.sat, [["09:00", "17:00"]], "the bad hours were saved anyway");
});

test("the exact Ramadan window is refused, and the morning hours are not saved either", async () => {
  // The real shape an Egyptian clinic enters for Ramadan: a normal morning plus an evening that
  // runs to 01:00. Before this check the clinic believed it had configured Ramadan hours and the
  // engine silently produced no evening slots at all (2026-12-10).
  const res = await request(app)
    .post("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${token}`)
    .send({ working_hours: { sat: [["10:00", "16:00"], ["20:00", "01:00"]] } });
  assert.equal(res.status, 400, "a window the engine cannot serve must not be saved");
  assert.match(String(res.body.error), /السبت|Saturday/, "the reason names the day");
  const after = await request(app)
    .get("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${token}`);
  assert.deepEqual(
    after.body.working_hours.sat,
    [["09:00", "17:00"]],
    "the morning window must not be saved on its own either",
  );
});

test("a blank price is not written into the clinic's price answer as free", async () => {
  const res = await request(app)
    .post("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${token}`)
    .send({
      price_list: [
        { service: "كشف أسنان", price: 0, currency: "EGP" },
        { service: "تنظيف", price: 350, currency: "EGP" },
      ],
    });
  assert.equal(res.status, 200);
  const priceItem = listKnowledgeBase(clinic.id).find((i) => i.question_key.includes("أسعار"));
  assert.ok(priceItem, "no price answer was written");
  assert.ok(!/(?:^|\s)0\s*جنيه/.test(priceItem.answer), `the price answer quoted a blank price: ${priceItem.answer}`);
  assert.ok(priceItem.answer.includes("تنظيف: 350 جنيه"), priceItem.answer);
  assert.ok(!priceItem.answer.includes("كشف أسنان"), `a service with no price was quoted: ${priceItem.answer}`);
});

test("when no price is set at all, the answer sends the patient to the clinic instead of a number", async () => {
  const res = await request(app)
    .post("/api/portal/clinic/settings")
    .set("Authorization", `Bearer ${token}`)
    .send({ price_list: [{ service: "كشف أسنان", price: 0, currency: "EGP" }] });
  assert.equal(res.status, 200);
  const priceItem = listKnowledgeBase(clinic.id).find((i) => i.question_key.includes("أسعار"));
  assert.ok(priceItem, "no price answer was written");
  assert.match(priceItem.answer, /اتصل بالعيادة|مش مسجلة/);
  assert.ok(!/[0-9٠-٩]/.test(priceItem.answer), `a number leaked into an answer with no prices: ${priceItem.answer}`);
});
