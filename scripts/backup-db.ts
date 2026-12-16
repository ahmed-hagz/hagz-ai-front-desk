/**
 * Copy the live SQLite database to a backup file without stopping the engine.
 *
 * The documented backup used to be `sqlite3 hagz.db ".backup backup.db"`, but the engine image
 * ships no sqlite3 CLI and the database lives on a named volume, so a buyer could not run it.
 * better-sqlite3 is already in the image, so this does the same job:
 *
 *   docker compose exec engine node --import tsx/esm scripts/backup-db.ts /app/db-data/hagz-backup.db
 *   docker compose cp engine:/app/db-data/hagz-backup.db ./hagz-backup.db
 *
 * Usage: backup-db.ts <target-path>   (source comes from DB_PATH, default /app/db-data/hagz.db)
 */
import Database from "better-sqlite3";
import { existsSync } from "node:fs";

const target = process.argv[2];
const source = process.env.DB_PATH?.trim() || "/app/db-data/hagz.db";

if (!target) {
  console.error("usage: node --import tsx/esm scripts/backup-db.ts <target-path>");
  process.exit(2);
}
if (!existsSync(source)) {
  console.error(`no database at ${source} — set DB_PATH or pass the right container`);
  process.exit(2);
}

const db = new Database(source, { readonly: true });
try {
  await db.backup(target);
  console.log(`backed up ${source} -> ${target}`);
} catch (err) {
  console.error(`backup failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
