/**
 * First-run checklist (2026-12-09).
 *
 * A new clinic should see, in plain terms, what is still missing before the bot can work
 * unattended. The checklist is derived from the clinic's own rows, so it is clinic-scoped
 * and it cannot claim a step is done when it is not.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic } from "../src/db/clinic.js";
import { createUser } from "../src/db/user.js";
import { upsertKnowledgeBaseItem } from "../src/db/knowledgeBase.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-checklist-"));
process.env.DB_PATH = path.join(work, "checklist.db");
process.env.PORTAL_SESSION_SECRET = "checklist-secret-0123456789abcdef0123456789";

let app: ReturnType<typeof createApp>;
let clinicId: number;
let token: string;

before(() => {
  getDbInstance();
  bootstrapClinic();
  const clinic = createClinic({
    name: "عيادة البداية",
    address: "شارع ٩",
    phone: "+201000005555",
    slug: "checklist-clinic",
    status: "active",
    working_hours: { sat: [["09:00", "17:00"]] },
    tz: "Africa/Cairo",
  });
  clinicId = clinic.id;
  const owner = createUser({
    clinic_id: clinicId,
    email: "checklist@clinic.test",
    password: "secret123",
    role: "owner",
  });
  token = signPortalToken({ userId: owner.id, clinicId, email: owner.email, role: owner.role });
  app = createApp();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a bare clinic is told exactly what is missing", async () => {
  const res = await request(app).get("/api/portal/overview").set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 200);
  const c = res.body.checklist;
  assert.equal(c.profile, true, "name, address and phone are filled");
  assert.equal(c.hours, true, "working hours were set");
  assert.equal(c.doctors, false);
  assert.equal(c.services, false);
  assert.equal(c.faq, false);
  assert.equal(c.team, false);
  assert.equal(c.whatsapp, false);
});

test("steps flip to done as the clinic actually fills them in", async () => {
  upsertKnowledgeBaseItem({
    clinic_id: clinicId,
    question_key: "بتقبلوا تأمين؟",
    keywords: ["تأمين", "insurance"],
    answer: "أيوه",
  });
  createUser({ clinic_id: clinicId, email: "reception@clinic.test", password: "secret123", role: "receptionist" });
  getDbInstance()
    .prepare(
      `UPDATE clinic SET doctors = ?, services = ? WHERE id = ?`,
    )
    .run(
      JSON.stringify([{ name: "د. سارة", specialty: "أسنان" }]),
      JSON.stringify([{ name: "كشف", price: 300 }]),
      clinicId,
    );

  const res = await request(app).get("/api/portal/overview").set("Authorization", `Bearer ${token}`);
  const c = res.body.checklist;
  assert.equal(c.doctors, true);
  assert.equal(c.services, true);
  assert.equal(c.faq, true);
  assert.equal(c.team, true);
  assert.equal(c.whatsapp, false, "WhatsApp is still not connected, and it must say so");
});

test("the checklist never counts another clinic's setup", async () => {
  const other = createClinic({
    name: "عيادة تانية",
    address: "شارع ١٠",
    phone: "+201000006666",
    slug: "checklist-other",
    status: "active",
    working_hours: { sat: [["09:00", "17:00"]] },
    tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم" }],
    services: [{ name: "كشف" }],
  });
  const owner = createUser({
    clinic_id: other.id,
    email: "other@clinic.test",
    password: "secret123",
    role: "owner",
  });
  const otherToken = signPortalToken({
    userId: owner.id,
    clinicId: other.id,
    email: owner.email,
    role: owner.role,
  });

  const res = await request(app).get("/api/portal/overview").set("Authorization", `Bearer ${otherToken}`);
  assert.equal(res.body.checklist.doctors, true);
  assert.equal(res.body.checklist.faq, false, "clinic B inherited clinic A's FAQ");
  assert.equal(res.body.checklist.team, false, "clinic B inherited clinic A's staff");
});

test("the overview no longer reports a made-up automation rate", async () => {
  const res = await request(app).get("/api/portal/overview").set("Authorization", `Bearer ${token}`);
  assert.equal(res.body.stats.aiAutomationRate, 0, "a clinic with no bookings has no automation rate");
});
