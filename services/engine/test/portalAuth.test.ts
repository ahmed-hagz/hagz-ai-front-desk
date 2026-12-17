import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  signPortalToken,
  verifyPortalToken,
  portalAuthMiddleware,
  resolveSecret,
  revokePortalToken,
  isTokenRevoked,
} from "../src/portalAuth.js";
import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic } from "../src/db/clinic.js";
import { createUser, setUserActive } from "../src/db/user.js";

// The middleware now checks the account row on every request (a disabled account's token stops
// working immediately), so this suite needs a real clinic and a real user in a temp DB.
const work = mkdtempSync(path.join(tmpdir(), "afd-portalauth-"));
process.env.DB_PATH = path.join(work, "portalauth.db");
getDbInstance();
const clinic = bootstrapClinic();
const owner = createUser({
  clinic_id: clinic.id,
  email: "dr.nour@alnoor.com",
  password: "secret12345",
  role: "owner",
});
const OWNER_ID = owner.id;

test("portalAuth — unit & middleware security guarantees", async (t) => {
  // Pin test secret (>= 32 chars)
  process.env.PORTAL_SESSION_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

  await t.test("signPortalToken produces valid signed token and verifyPortalToken extracts payload", () => {
    const token = signPortalToken({
      userId: 10,
      clinicId: 1,
      email: "doctor@alnoor.com",
      role: "owner",
    });

    assert.ok(token.includes("."), "Token must contain a dot separator");
    const payload = verifyPortalToken(token);
    assert.ok(payload, "Payload should be successfully verified");
    assert.equal(payload.userId, 10);
    assert.equal(payload.clinicId, 1);
    assert.equal(payload.email, "doctor@alnoor.com");
    assert.equal(payload.role, "owner");
    assert.ok(payload.exp > Math.floor(Date.now() / 1000), "Expiration must be in future");
  });

  await t.test("tampered token (payload modified) is rejected with null", () => {
    const token = signPortalToken({
      userId: 10,
      clinicId: 1,
      email: "doctor@alnoor.com",
      role: "owner",
    });

    const [payloadEncoded, signatureEncoded] = token.split(".");
    // Decode, alter clinicId from 1 to 2, re-encode without signature
    const rawPayload = JSON.parse(Buffer.from(payloadEncoded, "base64url").toString("utf8"));
    rawPayload.clinicId = 2;
    const tamperedPayloadEncoded = Buffer.from(JSON.stringify(rawPayload), "utf8").toString("base64url");
    const tamperedToken = `${tamperedPayloadEncoded}.${signatureEncoded}`;

    const verified = verifyPortalToken(tamperedToken);
    assert.equal(verified, null, "Tampered token must be rejected");
  });

  await t.test("expired token (exp in past) is rejected with null", () => {
    // Generate token with negative TTL
    const expiredToken = signPortalToken(
      {
        userId: 10,
        clinicId: 1,
        email: "doctor@alnoor.com",
        role: "owner",
      },
      -10 // Expired 10 seconds ago
    );

    const verified = verifyPortalToken(expiredToken);
    assert.equal(verified, null, "Expired token must be rejected");
  });

  await t.test("unsigned legacy base64 token is rejected with null", () => {
    const legacyToken = Buffer.from(
      JSON.stringify({ userId: 1, clinicId: 1, email: "admin@alnoor.com", role: "owner" })
    ).toString("base64");

    const verified = verifyPortalToken(legacyToken);
    assert.equal(verified, null, "Unsigned base64 token must be rejected");
  });

  await t.test("resolveSecret fails-fast when secret is < 32 characters", () => {
    process.env.PORTAL_SESSION_SECRET = "short-secret";
    assert.throws(
      () => resolveSecret(),
      /must be at least 32 characters/,
      "Short secret must throw fail-fast error"
    );
    // Restore
    process.env.PORTAL_SESSION_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";
  });

  // Test Express app wiring with portalAuthMiddleware
  const app = express();
  app.use(express.json());
  app.use(portalAuthMiddleware);

  // Protected portal UI page
  app.get("/portal", (req, res) => {
    res.send(`<h1>Portal Clinic ${req.portalUser?.clinicId}</h1>`);
  });

  // Protected portal API endpoint
  app.get("/api/portal/appointments", (req, res) => {
    res.json({ ok: true, clinicId: req.portalUser?.clinicId, appointments: [] });
  });

  // Protected CSV export
  app.get("/api/portal/appointments/export.csv", (req, res) => {
    res.type("text/csv").send("id,name,phone");
  });

  await t.test("/portal UI without token redirects to /login", async () => {
    const res = await request(app).get("/portal?clinic_id=2");
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, "/login");
  });

  await t.test("/api/portal/appointments without token returns 401 Unauthorized", async () => {
    const res = await request(app).get("/api/portal/appointments");
    assert.equal(res.status, 401);
    assert.match(res.body.error, /مطلوب تسجيل الدخول|session token/);
  });

  await t.test("/api/portal/appointments/export.csv without token returns 401", async () => {
    const res = await request(app).get("/api/portal/appointments/export.csv");
    assert.equal(res.status, 401);
  });

  await t.test("valid token grants 200 access to /api/portal/appointments", async () => {
    const validToken = signPortalToken({
      userId: OWNER_ID,
      clinicId: 1,
      email: "dr.nour@alnoor.com",
      role: "owner",
    });

    const res = await request(app)
      .get("/api/portal/appointments")
      .set("Authorization", `Bearer ${validToken}`);

    assert.equal(res.status, 200);
    assert.equal(res.body.clinicId, 1);
  });

  await t.test("token for clinic 1 attempting clinic_id=2 returns 403 Forbidden", async () => {
    const clinic1Token = signPortalToken({
      userId: OWNER_ID,
      clinicId: 1,
      email: "dr.nour@alnoor.com",
      role: "owner",
    });

    const res = await request(app)
      .get("/api/portal/appointments?clinic_id=2")
      .set("Authorization", `Bearer ${clinic1Token}`);

    assert.equal(res.status, 403);
    assert.match(res.body.error, /Cross-tenant access denied|غير مصرح/);
  });

  await t.test("tampered token on API returns 401 Unauthorized", async () => {
    const validToken = signPortalToken({
      userId: OWNER_ID,
      clinicId: 1,
      email: "dr.nour@alnoor.com",
      role: "owner",
    });

    const tampered = validToken.slice(0, -6) + "xxxxxx";
    const res = await request(app)
      .get("/api/portal/appointments")
      .set("Authorization", `Bearer ${tampered}`);

    assert.equal(res.status, 401);
  });

  await t.test("disabling the account ends its session immediately", async () => {
    const token = signPortalToken({
      userId: OWNER_ID,
      clinicId: clinic.id,
      email: "dr.nour@alnoor.com",
      role: "owner",
    });

    const before = await request(app)
      .get("/api/portal/appointments")
      .set("Authorization", `Bearer ${token}`);
    assert.equal(before.status, 200, "the active account lost its own session");

    assert.equal(setUserActive(OWNER_ID, clinic.id, false), true, "the account was not disabled");

    const after = await request(app)
      .get("/api/portal/appointments")
      .set("Authorization", `Bearer ${token}`);
    assert.equal(after.status, 401, "a disabled account kept working until its token expired");

    setUserActive(OWNER_ID, clinic.id, true);
  });
});

process.on("exit", () => rmSync(work, { recursive: true, force: true }));

test("two logins in the same second mint different tokens, and revoking one leaves the other alone (review round 3, item 1)", () => {
  const base = { userId: 7, clinicId: 1, email: "same-second@clinic.test", role: "owner" as const };
  // Freeze the clock so the two tokens are minted in the same wall-clock second, which is exactly
  // the case that used to produce a byte-identical token.
  const realNow = Date.now;
  Date.now = () => 1_800_000_000_000;
  try {
    const first = signPortalToken(base);
    const second = signPortalToken(base);
    assert.notEqual(first, second, "same-second logins still mint the same token");

    revokePortalToken(first);
    assert.equal(isTokenRevoked(first), true, "the revoked token is still accepted");
    assert.equal(isTokenRevoked(second), false, "revoking one session revoked a different one");
    assert.ok(verifyPortalToken(second), "the second session should still verify");
  } finally {
    Date.now = realNow;
  }
});
