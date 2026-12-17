/**
 * Staff (reception) accounts — clinic-scoped, owner-managed (2026-12-09).
 *
 * A clinic owner can add reception accounts that use the same dashboard. The risk this
 * suite pins: a staff account, or a hand-edited request, must never reach another clinic's
 * accounts, and a receptionist must never manage accounts at all.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-team-"));
process.env.DB_PATH = path.join(work, "team.db");
process.env.PORTAL_SESSION_SECRET = "team-test-secret-0123456789abcdef0123456789ab";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import {
  createUser,
  listUsersByClinic,
  setUserActive,
  type SanitizedUser,
} from "../src/db/user.js";
import { createApp } from "../src/server.js";
import { signPortalToken } from "../src/portalAuth.js";
import type { Express } from "express";

let app: Express;
let clinicA: Clinic;
let clinicB: Clinic;
let ownerA: SanitizedUser;
let ownerB: SanitizedUser;
let receptionA: SanitizedUser;

function tokenFor(u: SanitizedUser): string {
  return signPortalToken({
    userId: u.id,
    clinicId: u.clinic_id,
    email: u.email,
    role: u.role,
  });
}

const bearer = (u: SanitizedUser) => `Bearer ${tokenFor(u)}`;

before(() => {
  getDbInstance();
  bootstrapClinic();

  clinicA = createClinic({ name: "عيادة أ", address: "شارع أ", phone: "+201000000011", slug: "team-a", status: "active", working_hours: { sat: [["09:00", "13:00"]] }, tz: "Africa/Cairo" });
  clinicB = createClinic({ name: "عيادة ب", address: "شارع ب", phone: "+201000000012", slug: "team-b", status: "active", working_hours: { sat: [["09:00", "13:00"]] }, tz: "Africa/Cairo" });

  ownerA = createUser({ clinic_id: clinicA.id, email: "owner-a@team.test", password: "secret12345", role: "owner" });
  ownerB = createUser({ clinic_id: clinicB.id, email: "owner-b@team.test", password: "secret12345", role: "owner" });
  receptionA = createUser({ clinic_id: clinicA.id, email: "rec-a@team.test", password: "secret12345", role: "receptionist" });

  app = createApp();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("owner lists only their own clinic's accounts", async () => {
  const res = await request(app).get("/api/portal/users").set("Authorization", bearer(ownerA));
  assert.equal(res.status, 200);
  const emails = res.body.users.map((u: any) => u.email);
  assert.ok(emails.includes("owner-a@team.test"));
  assert.ok(emails.includes("rec-a@team.test"));
  assert.ok(!emails.includes("owner-b@team.test"), "clinic B's owner leaked into clinic A's list");
  // No password material ever leaves the server.
  assert.ok(!("password_hash" in res.body.users[0]));
});

test("owner adds a reception account and it can sign in, scoped to the same clinic", async () => {
  const created = await request(app)
    .post("/api/portal/users")
    .set("Authorization", bearer(ownerA))
    .send({ email: "New.Rec@team.test", password: "welcome12345" });
  assert.equal(created.status, 200);
  assert.equal(created.body.user.role, "receptionist");
  assert.equal(created.body.user.clinic_id, clinicA.id);
  assert.equal(created.body.user.email, "new.rec@team.test");

  const login = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: "new.rec@team.test", password: "welcome12345" });
  assert.equal(login.status, 200);

  const list = await request(app).get("/api/portal/users").set("Authorization", bearer(ownerA));
  assert.ok(list.body.users.some((u: any) => u.email === "new.rec@team.test"));
});

test("receptionist cannot list, create, or disable accounts", async () => {
  const list = await request(app).get("/api/portal/users").set("Authorization", bearer(receptionA));
  assert.equal(list.status, 403);

  const create = await request(app)
    .post("/api/portal/users")
    .set("Authorization", bearer(receptionA))
    .send({ email: "sneaky@team.test", password: "secret12345" });
  assert.equal(create.status, 403);

  const patch = await request(app)
    .patch(`/api/portal/users/${receptionA.id}`)
    .set("Authorization", bearer(receptionA))
    .send({ active: false });
  assert.equal(patch.status, 403);
});

test("owner B cannot disable clinic A's reception account", async () => {
  const res = await request(app)
    .patch(`/api/portal/users/${receptionA.id}`)
    .set("Authorization", bearer(ownerB))
    .send({ active: false });
  assert.equal(res.status, 404, "clinic A's account must not exist for clinic B");

  const still = listUsersByClinic(clinicA.id).find((u) => u.id === receptionA.id);
  assert.equal(still?.active, true, "cross-clinic disable changed clinic A's account");
});

test("owner B cannot create an account into clinic A through a spoofed body", async () => {
  const res = await request(app)
    .post("/api/portal/users")
    .set("Authorization", bearer(ownerB))
    .send({ email: "spoof@team.test", password: "secret12345", clinic_id: clinicA.id });
  assert.equal(res.status, 403);
  assert.ok(!listUsersByClinic(clinicA.id).some((u) => u.email === "spoof@team.test"));
});

test("owner can disable and re-enable a reception account; a disabled account cannot sign in", async () => {
  const target = listUsersByClinic(clinicA.id).find((u) => u.email === "rec-a@team.test")!;

  const off = await request(app)
    .patch(`/api/portal/users/${target.id}`)
    .set("Authorization", bearer(ownerA))
    .send({ active: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.ok, true);

  const blocked = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: "rec-a@team.test", password: "secret12345" });
  assert.equal(blocked.status, 401, "a disabled account still signed in");

  const on = await request(app)
    .patch(`/api/portal/users/${target.id}`)
    .set("Authorization", bearer(ownerA))
    .send({ active: true });
  assert.equal(on.status, 200);

  const allowed = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: "rec-a@team.test", password: "secret12345" });
  assert.equal(allowed.status, 200);
});

test("the owner account itself cannot be disabled or demoted", async () => {
  const res = await request(app)
    .patch(`/api/portal/users/${ownerA.id}`)
    .set("Authorization", bearer(ownerA))
    .send({ active: false });
  assert.equal(res.status, 400);
  assert.equal(listUsersByClinic(clinicA.id).find((u) => u.id === ownerA.id)?.active, true);
});

test("input validation: bad email, short password, duplicate email", async () => {
  const badEmail = await request(app)
    .post("/api/portal/users")
    .set("Authorization", bearer(ownerA))
    .send({ email: "not-an-email", password: "secret12345" });
  assert.equal(badEmail.status, 400);

  const short = await request(app)
    .post("/api/portal/users")
    .set("Authorization", bearer(ownerA))
    .send({ email: "short@team.test", password: "123" });
  assert.equal(short.status, 400);

  const dupe = await request(app)
    .post("/api/portal/users")
    .set("Authorization", bearer(ownerA))
    .send({ email: "owner-a@team.test", password: "secret12345" });
  assert.equal(dupe.status, 409);
});

test("db-level guard: setUserActive is scoped to the owning clinic", () => {
  const before = listUsersByClinic(clinicA.id).find((u) => u.email === "rec-a@team.test")!;
  assert.equal(setUserActive(before.id, clinicB.id, false), false, "clinic B disabled clinic A's user");
  assert.equal(listUsersByClinic(clinicA.id).find((u) => u.id === before.id)?.active, true);
});

test("an unauthenticated caller gets 401, not an empty list", async () => {
  const res = await request(app).get("/api/portal/users");
  assert.equal(res.status, 401);
});

test("a receptionist cannot disconnect the clinic's WhatsApp session", async () => {
  const res = await request(app)
    .post("/api/portal/channels/disconnect")
    .set("Authorization", bearer(receptionA));
  assert.equal(res.status, 403, "reception disconnected the WhatsApp channel");
});
