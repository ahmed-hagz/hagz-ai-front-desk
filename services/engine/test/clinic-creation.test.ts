/**
 * Who may create a clinic (2026-12-09, Main's decision).
 *
 * The sale shape is source code deployed per clinic: no billing, no email verification, no abuse
 * handling. So clinic creation is an operator action, behind one documented flag,
 * ALLOW_SELF_SERVE_SIGNUP (default false). With the flag off a signed-in clinic user - owner or
 * receptionist - is refused on both creation routes and no clinic row is written; with it on, the
 * routes behave as self-serve signup.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-signup-"));
process.env.DB_PATH = path.join(work, "signup.db");
process.env.PORTAL_SESSION_SECRET = "signup-test-secret-0123456789abcdef0123456789a";
process.env.INTERNAL_API_TOKEN = "operator-token-123";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import { createUser, type SanitizedUser } from "../src/db/user.js";
import { createApp } from "../src/server.js";
import { signPortalToken } from "../src/portalAuth.js";
import type { Express } from "express";

let app: Express;
let clinic: Clinic;
let owner: SanitizedUser;
let reception: SanitizedUser;

const countClinics = () =>
  (getDbInstance().prepare("SELECT COUNT(*) AS n FROM clinic").get() as { n: number }).n;

function bearer(u: SanitizedUser): string {
  return `Bearer ${signPortalToken({ userId: u.id, clinicId: clinic.id, email: u.email, role: u.role })}`;
}

before(() => {
  getDbInstance();
  bootstrapClinic();
  clinic = createClinic({
    name: "عيادة التسجيل",
    address: "شارع ١",
    phone: "+201000003333",
    slug: "signup-a",
    status: "active",
    working_hours: { sat: [["09:00", "13:00"]] },
    tz: "Africa/Cairo",
  });
  owner = createUser({ clinic_id: clinic.id, email: "signup-owner@clinic.test", password: "secret12345", role: "owner" });
  reception = createUser({ clinic_id: clinic.id, email: "signup-recep@clinic.test", password: "secret12345", role: "receptionist" });
  app = createApp();
});

after(() => {
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("with signup off, no signed-in clinic user can create a clinic on either route", async () => {
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
  const before = countClinics();

  for (const who of [owner, reception]) {
    const onboard = await request(app)
      .post("/api/portal/clinic/onboard")
      .set("Authorization", bearer(who))
      .send({ name: "عيادة جديدة", phone: "+201000009999" });
    assert.equal(onboard.status, 403, `${who.role} created a clinic through onboard`);

    const legacy = await request(app)
      .post("/api/clinics")
      .set("Authorization", bearer(who))
      .send({ name: "عيادة جديدة", phone: "+201000009998" });
    assert.equal(legacy.status, 403, `${who.role} created a clinic through /api/clinics`);
  }

  assert.equal(countClinics(), before, "a clinic row was written despite the refusal");
});

test("with signup off, the operator credential still creates a clinic", async () => {
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
  const before = countClinics();
  const res = await request(app)
    .post("/api/clinics")
    .set("x-internal-token", process.env.INTERNAL_API_TOKEN!)
    .send({ name: "عيادة المشغل", phone: "+201000009997" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(countClinics(), before + 1);
});

test("with signup on, a signed-in owner can create a clinic on both routes", async () => {
  process.env.ALLOW_SELF_SERVE_SIGNUP = "true";
  const before = countClinics();

  const onboard = await request(app)
    .post("/api/portal/clinic/onboard")
    .set("Authorization", bearer(owner))
    .send({ name: "عيادة ذاتية", phone: "+201000009996" });
  assert.equal(onboard.status, 200, JSON.stringify(onboard.body));

  const legacy = await request(app)
    .post("/api/clinics")
    .set("Authorization", bearer(owner))
    .send({ name: "عيادة ذاتية ٢", phone: "+201000009995" });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));

  assert.equal(countClinics(), before + 2);
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
});

test("with signup off, the public signup route cannot create a clinic either", async () => {
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
  const before = countClinics();
  const res = await request(app)
    .post("/api/portal/auth/signup")
    .send({ name: "عيادة عامة", phone: "+201000009994", email: "new@clinic.test", password: "secret12345" });
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(countClinics(), before, "the public signup route wrote a clinic with the flag off");
});

test("with signup on, the public signup route creates the clinic and its owner", async () => {
  process.env.ALLOW_SELF_SERVE_SIGNUP = "true";
  const before = countClinics();
  const res = await request(app)
    .post("/api/portal/auth/signup")
    .send({ name: "عيادة عامة ٢", phone: "+201000009993", email: "new2@clinic.test", password: "secret12345" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(countClinics(), before + 1);
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
});

test("signup resolves existing generated slugs deterministically and the DB refuses duplicates", async () => {
  process.env.ALLOW_SELF_SERVE_SIGNUP = "true";
  try {
    const name = "عيادة تصادم";
    const base = "عيادة-تصادم";
    for (const slug of [base, `${base}-2`]) {
      createClinic({ name, slug, address: "شارع", phone: "+201000009981", tz: "Africa/Cairo", working_hours: {} });
    }
    const res = await request(app).post("/api/portal/auth/signup")
      .send({ name, phone: "+201000009982", email: "slug-retry@clinic.test", password: "secret12345" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.clinic.slug, `${base}-3`);
    assert.throws(() => getDbInstance().prepare("UPDATE clinic SET slug = ? WHERE id = ?").run(base, res.body.clinic.id), /UNIQUE constraint failed: clinic.slug/);
  } finally {
    delete process.env.ALLOW_SELF_SERVE_SIGNUP;
  }
});

test("with signup off the signup page shows the operator-only notice instead of a form", async () => {
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
  const off = await request(app).get("/signup");
  assert.equal(off.status, 200);
  assert.ok(off.text.includes("التسجيل مفتوح للمشغّل فقط"), "the Arabic notice is missing");
  assert.ok(!off.text.includes('id="tab-btn-signup"'), "the page still offers a signup tab");

  process.env.ALLOW_SELF_SERVE_SIGNUP = "true";
  const on = await request(app).get("/signup");
  assert.ok(on.text.includes('id="tab-btn-signup"'), "the form is missing when signup is allowed");
  assert.ok(!on.text.includes("التسجيل مفتوح للمشغّل فقط"));
  delete process.env.ALLOW_SELF_SERVE_SIGNUP;
});
