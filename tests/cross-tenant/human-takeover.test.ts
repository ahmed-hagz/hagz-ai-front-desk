/**
 * Human takeover flag (T031, US3) — conversation_state.human_takeover column + toggle.
 *
 * Runs inside the Docker container (better-sqlite3, research.md R11).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { setupTenantDb } from "./harness.js";
import {
  upsertConversationState,
  getConversationState,
  setHumanTakeover,
  getHumanTakeover,
  resetConversationState,
  deleteConversationState,
} from "../../services/engine/src/db/conversationState.js";
import { ensureClinicId } from "../../services/engine/src/db/clinic.js";

const pair = setupTenantDb();
after(() => pair.cleanup());

test("human_takeover defaults to false on upsert", () => {
  upsertConversationState("cust-1", { state: "welcome" });
  const row = getConversationState("cust-1");
  assert.equal(row?.human_takeover, false, "default human_takeover is false");
});

test("setHumanTakeover / getHumanTakeover round-trip", () => {
  upsertConversationState("cust-2", { state: "choosing_slot" });

  // Initially false
  assert.equal(getHumanTakeover("cust-2"), false);

  // Set to true
  setHumanTakeover("cust-2", true);
  assert.equal(getHumanTakeover("cust-2"), true);
  const rowTrue = getConversationState("cust-2");
  assert.equal(rowTrue?.human_takeover, true);

  // Set back to false
  setHumanTakeover("cust-2", false);
  assert.equal(getHumanTakeover("cust-2"), false);
  const rowFalse = getConversationState("cust-2");
  assert.equal(rowFalse?.human_takeover, false);
});

test("human_takeover is scoped by clinic (fail-closed isolation)", () => {
  upsertConversationState("cust-shared", { state: "welcome" }, pair.clinicA.id);
  setHumanTakeover("cust-shared", true, pair.clinicA.id);

  // A sees true
  const aRow = getConversationState("cust-shared", pair.clinicA.id);
  assert.equal(aRow?.human_takeover, true);

  // B's upsert creates a separate row; A's flag doesn't leak
  upsertConversationState("cust-shared", { state: "welcome" }, pair.clinicB.id);
  const bRow = getConversationState("cust-shared", pair.clinicB.id);
  assert.equal(bRow?.human_takeover, false);

  // Reading without a clinic never falls through to another tenant's row.
  const unscoped = getConversationState("cust-shared");
  assert.equal(unscoped, null, "the bootstrap clinic has no such conversation");
});

test("takeover on one patient never flips another patient with a similar number", () => {
  upsertConversationState("01000000001", { state: "welcome" }, pair.clinicA.id);
  upsertConversationState("01000000002", { state: "welcome" }, pair.clinicA.id);
  setHumanTakeover("01000000001", true, pair.clinicA.id);
  assert.equal(getHumanTakeover("01000000001", pair.clinicA.id), true);
  assert.equal(getHumanTakeover("01000000002", pair.clinicA.id), false, "prefix match must not leak");
});

test("resetConversationState clears human_takeover", () => {
  upsertConversationState("cust-3", { state: "confirming" }, pair.clinicA.id);
  setHumanTakeover("cust-3", true, pair.clinicA.id);
  assert.equal(getHumanTakeover("cust-3", pair.clinicA.id), true);

  resetConversationState("cust-3", pair.clinicA.id);
  const row = getConversationState("cust-3", pair.clinicA.id);
  assert.equal(row?.state, "welcome");
  assert.equal(row?.human_takeover, false, "reset clears human_takeover");
});

test("deleteConversationState removes the row", () => {
  upsertConversationState("cust-4", { state: "welcome" });
  assert.ok(getConversationState("cust-4"));

  deleteConversationState("cust-4");
  assert.equal(getConversationState("cust-4"), null);
});