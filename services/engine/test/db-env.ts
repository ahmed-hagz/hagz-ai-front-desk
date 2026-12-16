/**
 * Test-run database isolation (2026-12-10).
 *
 * Loaded with `--import` before every engine test file. It points DB_PATH at a throwaway file
 * in the OS temp dir unless the file already set one itself.
 *
 * Why: `dbFilePath()` falls back to `db/hagz.db` inside the repository. On a developer machine
 * that is a test file, but on an install where DB_PATH is unset it is the clinic's live
 * database, so a test run could write into real appointments. A test must never open it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const configured = (process.env.DB_PATH ?? "").trim();
const insideRepo = configured === "" || !path.isAbsolute(configured) || configured.includes(`${path.sep}db${path.sep}hagz.db`);

if (insideRepo) {
  const dir = mkdtempSync(path.join(tmpdir(), "afd-test-db-"));
  process.env.DB_PATH = path.join(dir, "test.db");
}
