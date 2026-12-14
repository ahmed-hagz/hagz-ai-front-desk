/**
 * Media isolation (T023, US1) — FR-005: files live under `/clinics/{clinic_id}/…`, and a
 * presigned URL is issued ONLY after a per-clinic authorization check (the requesting
 * clinic must own the object). A URL for clinic A's object requested by clinic B is
 * refused; every presigned URL is time-limited.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { setupTenantDb } from "./harness.js";
import {
  issuePresignedUrl,
  verifyPresignedUrl,
  MediaAuthorizationError,
} from "../../services/shared/src/media.js";

const pair = setupTenantDb();
after(() => pair.cleanup());

test("a presigned URL for A's object is refused when requested by B (FR-005)", () => {
  const objectKeyA = `/clinics/${pair.clinicA.id}/media/receipt.jpg`;

  // A requesting its own object → allowed.
  const urlForA = issuePresignedUrl(pair.clinicA.id, objectKeyA);
  assert.ok(verifyPresignedUrl(urlForA), "A's own URL verifies");

  // B requesting A's object → refused at the authorization check.
  assert.throws(
    () => issuePresignedUrl(pair.clinicB.id, objectKeyA),
    MediaAuthorizationError,
    "B must not mint a URL for A's object",
  );
});

test("a presigned URL expires after its TTL", () => {
  const t0 = "2026-08-12T00:00:00.000Z";
  const objectKey = `/clinics/${pair.clinicA.id}/media/x.jpg`;

  const url = issuePresignedUrl(pair.clinicA.id, objectKey, {
    ttlMs: 60_000,
    now: new Date(t0),
  });
  assert.ok(verifyPresignedUrl(url, { now: new Date(t0) }), "valid at issue time");
  assert.ok(
    !verifyPresignedUrl(url, { now: new Date("2026-08-12T00:01:01.000Z") }),
    "expired 1s after the 60s TTL",
  );
});

test("an object key that lies outside the requesting clinic's prefix is refused", () => {
  assert.throws(
    () => issuePresignedUrl(pair.clinicB.id, `/clinics/${pair.clinicA.id}/media/other.jpg`),
    MediaAuthorizationError,
    "B cannot mint a URL for an A-prefixed key",
  );
});