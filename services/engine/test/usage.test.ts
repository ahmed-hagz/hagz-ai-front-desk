/**
 * Per-clinic usage (2026-12-09): the numbers an owner's subscription price is set against, so they
 * have to come from the provider's own counts and be summed per local day, not guessed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-usage-"));
process.env.DB_PATH = path.join(work, "usage.db");

import { getDbInstance } from "../src/db.js";
import { getUsageToday, listUsageToday, recordTurn, usageDay } from "../src/db/usage.js";

let clinicId = 0;

before(() => {
  const db = getDbInstance();
  const info = db
    .prepare(
      `INSERT INTO clinic (name, address, phone, slug, status, working_hours, slot_minutes, tz)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("عيادة الاستخدام", "شارع", "+201000008888", "usage-clinic", "active", "{}", 20, "Africa/Cairo");
  clinicId = Number(info.lastInsertRowid);
});

after(() => {
  rmSync(work, { recursive: true, force: true });
});

test("the usage day is the clinic's local day, not UTC", () => {
  // 23:30 in Cairo on 9 December is still 9 December locally, but 21:30 UTC the same day.
  const evening = new Date("2026-12-09T21:30:00Z");
  assert.equal(usageDay(evening), "2026-12-09");
  // 22:30 UTC on 9 December is already 00:30 on 10 December in Cairo.
  assert.equal(usageDay(new Date("2026-12-09T22:30:00Z")), "2026-12-10");
});

test("turns and tokens accumulate for the day and stay per clinic", () => {
  const now = new Date("2026-12-09T09:00:00Z");
  recordTurn(clinicId, { promptTokens: 4000, completionTokens: 300 }, now);
  recordTurn(clinicId, { promptTokens: 3800, completionTokens: 250 }, now);

  const today = getUsageToday(clinicId, now);
  assert.equal(today.turns, 2, "both turns should count");
  assert.equal(today.promptTokens === undefined ? today.prompt_tokens : (today as any).prompt_tokens, 7800);
  assert.equal((today as any).completion_tokens, 550);
  assert.equal((today as any).requests, 2);

  const other = getDbInstance()
    .prepare(
      `INSERT INTO clinic (name, address, phone, slug, status, working_hours, slot_minutes, tz)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("عيادة تانية", "شارع", "+201000009999", "usage-clinic-2", "active", "{}", 20, "Africa/Cairo");
  const otherId = Number(other.lastInsertRowid);
  assert.equal(getUsageToday(otherId, now).turns, 0, "a clinic with no traffic must not inherit another's usage");

  const rows = listUsageToday(now);
  assert.ok(rows.some((r) => r.clinic_id === clinicId && r.turns === 2), "the day list should include the clinic");
  assert.ok(!rows.some((r) => r.clinic_id === otherId), "a silent clinic should not appear");
});

test("a turn with no provider usage still counts as a turn", () => {
  const now = new Date("2026-12-08T09:00:00Z");
  recordTurn(clinicId, {}, now);
  const yesterday = getUsageToday(clinicId, now);
  assert.equal(yesterday.turns, 1);
  assert.equal((yesterday as any).prompt_tokens, 0);
});
