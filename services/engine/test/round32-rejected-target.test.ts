import test from "node:test";
import assert from "node:assert/strict";
import { targetRejectedRecently, markTargetRejected, resetRejectedTargets } from "../src/llm.js";

// A 400 is our request being wrong, not the provider being down (2026-12-11 live: the primary
// rejected a plain greeting turn, the backup then answered in prose twice and the patient got the
// glitch line). The model that rejected our payload is skipped for a while so the next turn goes
// straight to a model that answers instead of paying for the same rejection again.
test("a rejected target is skipped for the cooldown and then offered again", () => {
  resetRejectedTargets();
  const t = { provider: "gemini", model: "gemini-3.5-flash-lite" };
  const other = { provider: "gemini", model: "gemini-3-flash-preview" };
  assert.equal(targetRejectedRecently(t), false, "clean start");

  const at = 1_800_000_000_000;
  markTargetRejected(t, at);
  assert.equal(targetRejectedRecently(t, at + 60_000), true, "skipped a minute later");
  assert.equal(targetRejectedRecently(t, at + 14 * 60_000), true, "skipped inside the window");
  assert.equal(targetRejectedRecently(t, at + 16 * 60_000), false, "offered again after the cooldown");
  assert.equal(targetRejectedRecently(other, at + 60_000), false, "another model is unaffected");
});
