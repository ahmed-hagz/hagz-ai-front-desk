/**
 * First run on a fresh install (2026-12-09).
 *
 * Signup is operator-only by default, but a brand-new deployment has no account at all: if the
 * first signup were refused too, a buyer's install would have no way in. So the very first
 * signup is allowed with the flag off, and every later one is not.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-firstrun-"));
process.env.DB_PATH = path.join(work, "firstrun.db");
process.env.PORTAL_SESSION_SECRET = "firstrun-test-secret-0123456789abcdef012345678";
process.env.INTERNAL_API_TOKEN = "firstrun-operator-token";
delete process.env.ALLOW_SELF_SERVE_SIGNUP;

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";

const app = createApp();

before(() => {
  getDbInstance();
  bootstrapClinic();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("on a fresh install the login page offers the signup form", async () => {
  // The API accepts the first signup; the page has to offer it, or a buyer sees "ask your
  // operator" on a system that has no operator yet.
  const res = await request(app).get("/login");
  assert.equal(res.status, 200);
  assert.ok(res.text.includes('id="tab-btn-signup"'), "the first-run page hid the only way in");
  assert.ok(!res.text.includes("التسجيل مفتوح للمشغّل فقط"), "the first-run page told the buyer to ask an operator");
});

test("on a fresh install the first signup is allowed even with self-serve off", async () => {
  const res = await request(app)
    .post("/api/portal/auth/signup")
    .send({
      name: "عيادة أول تشغيل",
      phone: "+201000005555",
      email: "first@clinic.test",
      password: "secret12345",
    });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // The session is the httpOnly cookie, never a token the page can read (review H1).
  const cookies = String(res.headers["set-cookie"] ?? "");
  assert.match(cookies, /portal_token=/, "the first owner gets a session cookie");
  assert.match(cookies, /HttpOnly/, "the session cookie is unreadable from JavaScript");
  assert.equal(res.body.token, undefined, "the session token came back in the JSON body");
});

test("once an account exists the page hides the form again and says why", async () => {
  const res = await request(app).get("/login");
  assert.equal(res.status, 200);
  assert.ok(!res.text.includes('id="tab-btn-signup"'), "signup stayed open after the first account");
  assert.ok(res.text.includes("التسجيل مفتوح للمشغّل فقط"), "the page stopped explaining why signup is closed");
});

test("the second signup is refused with self-serve off", async () => {
  const res = await request(app)
    .post("/api/portal/auth/signup")
    .send({
      name: "عيادة تانية",
      phone: "+201000005556",
      email: "second@clinic.test",
      password: "secret12345",
    });
  assert.equal(res.status, 403, JSON.stringify(res.body));
});
