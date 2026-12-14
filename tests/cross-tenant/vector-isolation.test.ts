/**
 * Vector isolation (T022, US1) — RAG scope (FR-004): a similarity query MUST carry
 * clinic_id; the retrieval of clinic A's embedded chunks must NEVER return B's chunks.
 * Purge path (FR-018 vector purge) scopes to one clinic.
 *
 * Runs inside the Docker container (better-sqlite3, research.md R11).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { setupTenantDb } from "./harness.js";
import { requiresClinicId, TenantGuardError } from "../../services/shared/src/db/guard.js";
import {
  insertChunk,
  searchByClinic,
  purgeByClinic,
} from "../../services/engine/src/db/vector.js";

const pair = setupTenantDb();
after(() => pair.cleanup());

test("A's vector chunks are invisible to B's search (FR-004)", () => {
  insertChunk({ clinic_id: pair.clinicA.id, chunk: "سعر الكشف ٤٥٠ ج", source_id: "kb-1" });
  insertChunk({ clinic_id: pair.clinicA.id, chunk: "مواعيد العيادة عشرة لفردة", source_id: "kb-2" });
  insertChunk({ clinic_id: pair.clinicB.id, chunk: "بيانات سرية خاصة بعيادة B", source_id: "kb-3" });

  const aChunks = searchByClinic(pair.clinicA.id);
  assert.equal(aChunks.length, 2, "A sees exactly its 2 chunks");
  assert.ok(
    aChunks.every((c) => c.clinic_id === pair.clinicA.id),
    "every A chunk is A-owned",
  );

  const bChunks = searchByClinic(pair.clinicB.id);
  assert.equal(bChunks.length, 1, "B sees exactly its 1 chunk");
  assert.ok(
    bChunks.every((c) => c.clinic_id === pair.clinicB.id),
    "every B chunk is B-owned",
  );
  assert.ok(
    !bChunks.some((c) => c.clinic_id === pair.clinicA.id),
    "no A chunk leaks into B's search",
  );
});

test("a vector search without a clinic scope is rejected by the guard (fail-closed)", () => {
  assert.throws(
    () => requiresClinicId("SELECT * FROM vector_embedding ORDER BY id"),
    TenantGuardError,
    "unscoped vector SELECT is rejected",
  );
  assert.doesNotThrow(() =>
    requiresClinicId("SELECT * FROM vector_embedding WHERE clinic_id = ? ORDER BY id"),
  );
});

test("purgeByClinic removes only that clinic's chunks (FR-018 purge path)", () => {
  // Order-independent: the suite shares one module-level DB (earlier tests already
  // inserted A+B chunks), so snapshot the pre-existing counts and assert deltas.
  const aBefore = searchByClinic(pair.clinicA.id).length;
  const bBefore = searchByClinic(pair.clinicB.id).length;

  insertChunk({ clinic_id: pair.clinicA.id, chunk: "أ", source_id: "x" });
  insertChunk({ clinic_id: pair.clinicB.id, chunk: "ب", source_id: "y" });

  const removed = purgeByClinic(pair.clinicA.id);
  assert.equal(removed, aBefore + 1, "A purged its prior chunks plus the new one");
  assert.equal(searchByClinic(pair.clinicA.id).length, 0, "A is empty after purge");
  assert.equal(searchByClinic(pair.clinicB.id).length, bBefore + 1, "B is untouched by A's purge");
});