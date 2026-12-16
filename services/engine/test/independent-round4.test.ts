/**
 * Independent verifier, round 4 (2026-12-10). Not written by the author.
 *
 * OPERATIONS.md ships `.env.example` with `DB_PATH=` (empty) and says: "Leave empty to use the
 * OS data dir". `dbFilePath()` returns the empty string in that case, and better-sqlite3 treats
 * an empty filename as a TEMPORARY database: `PRAGMA database_list` reports file "", the tables
 * live only for the life of the connection, and nothing is written to disk. A clinic that
 * follows the runbook therefore loses every booking, patient and reminder on restart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dbFilePath } from "../src/db.js";

test("DB_PATH='' (the value shipped in .env.example) must not open a throwaway database", () => {
  const saved = process.env.DB_PATH;
  process.env.DB_PATH = "";
  try {
    const resolved = dbFilePath();
    assert.notEqual(
      resolved,
      "",
      "dbFilePath() returned an empty filename: better-sqlite3 opens a temporary database, so a restart starts from an empty clinic with no error",
    );
  } finally {
    if (saved === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = saved;
  }
});
