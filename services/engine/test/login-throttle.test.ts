/**
 * Portal login throttle (2026-12-09).
 *
 * A clinic owner's password protects every patient record the clinic has. Without a limit, the
 * login route answers unlimited guesses at network speed. Ten wrong passwords for one address in
 * fifteen minutes now gets a 429, and a successful sign-in clears the count.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic } from "../src/db/clinic.js";
import { createUser } from "../src/db/user.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-throttle-"));
process.env.DB_PATH = path.join(work, "throttle.db");
process.env.PORTAL_SESSION_SECRET = "throttle-secret-0123456789abcdef0123456789";

let app: ReturnType<typeof createApp>;

before(() => {
  getDbInstance();
  const clinic = bootstrapClinic();
  createUser({ clinic_id: clinic.id, email: "brute@clinic.test", password: "correct-horse", role: "owner" });
  createUser({ clinic_id: clinic.id, email: "other@clinic.test", password: "correct-horse", role: "owner" });
  app = createApp();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("ten wrong passwords close the door for that address", async () => {
  for (let i = 1; i <= 10; i += 1) {
    const res = await request(app)
      .post("/api/portal/auth/login")
      .send({ email: "brute@clinic.test", password: `wrong-${i}` });
    assert.equal(res.status, 401, `attempt ${i} was not refused as a bad password`);
  }

  const blocked = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: "brute@clinic.test", password: "wrong-again" });
  assert.equal(blocked.status, 429, "guessing continued past ten attempts");
  assert.ok(blocked.headers["retry-after"], "no Retry-After header on the throttle");

  const stillBlocked = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: "brute@clinic.test", password: "correct-horse" });
  assert.equal(stillBlocked.status, 429, "the right password got in while the door was closed");
});

test("the throttle is per address, not a global lockout", async () => {
  const other = await request(app)
    .post("/api/portal/auth/login")
    .send({ email: "other@clinic.test", password: "correct-horse" });
  assert.equal(other.status, 200, "one address's failures locked out another account");
  assert.match(String(other.headers["set-cookie"] ?? ""), /portal_token=/, "no session cookie returned");
  assert.equal(other.body.token, undefined, "the session token came back in the JSON body");
});
