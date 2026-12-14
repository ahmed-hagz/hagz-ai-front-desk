/**
 * SQLite under real load — measured, not opined (2026-12-13).
 *
 * A booking write is what a clinic does when a patient confirms. This measures the shipped
 * configuration (WAL, busy_timeout 3000) with several processes writing bookings at the same time,
 * the way the engine and the scheduler share one file, and reports where it stops being trivial:
 * p50/p95/p99 write latency, SQLITE_BUSY, and lock timeouts.
 *
 * It also runs the same load with WAL off, so the difference is visible rather than assumed.
 *
 * Usage: npx tsx scripts/sqlite-load.ts [--workers 8] [--ms 3000]
 *        npx tsx scripts/sqlite-load.ts --worker <dbPath> <journalMode> <ms>   (internal)
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const flag = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};

// ── worker mode ────────────────────────────────────────────────────────────
if (args[0] === "--worker") {
  const [, dbPath, journalMode, msRaw, outPath] = args;
  const ms = Number(msRaw);
  const db = new DatabaseSync(dbPath);
  // With WAL off, several processes asking for the journal mode at once is itself a lock fight;
  // record it rather than crashing the measurement (that is the finding, not a harness failure).
  const setupErrors: string[] = [];
  try {
    db.exec(`PRAGMA journal_mode = ${journalMode};`);
  } catch (err) {
    setupErrors.push(`journal_mode: ${String((err as Error).message).slice(0, 60)}`);
  }
  db.exec("PRAGMA busy_timeout = 3000;");
  const insert = db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, start_at, end_at, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'confirmed', 'whatsapp', ?, ?)`,
  );
  const latencies: number[] = [];
  const errors: string[] = [...setupErrors];
  const stop = Date.now() + ms;
  let n = 0;
  while (Date.now() < stop) {
    const t0 = performance.now();
    try {
      const now = new Date().toISOString();
      insert.run(randomUUID(), 1, "+201000000000", "patient", `2026-12-${String(14 + (n % 10)).padStart(2, "0")}T09:00:00`, `2026-12-${String(14 + (n % 10)).padStart(2, "0")}T09:30:00`, now, now);
      latencies.push(performance.now() - t0);
    } catch (err) {
      errors.push(String((err as Error).message).slice(0, 60));
    }
    n += 1;
  }
  db.close();
  writeFileSync(outPath, JSON.stringify({ latencies, errors }));
  process.exit(0);
}

// ── parent mode ────────────────────────────────────────────────────────────
const workers = flag("workers", 8);
const ms = flag("ms", 3000);
const work = mkdtempSync(path.join(tmpdir(), "hagz-sqlite-"));

function stats(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0);
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s[s.length - 1] ?? 0 };
}

function runWorker(dbPath: string, journalMode: string): Promise<{ latencies: number[]; errors: string[] }> {
  return new Promise((resolve, reject) => {
    const outPath = `${dbPath}.${Math.random().toString(36).slice(2)}.json`;
    const child = spawn(process.execPath, ["--import", "tsx/esm", import.meta.filename, "--worker", dbPath, journalMode, String(ms), outPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`worker failed: ${err.slice(0, 300)}`));
      try {
        const parsed = JSON.parse(readFileSync(outPath, "utf8"));
        rmSync(outPath, { force: true });
        resolve(parsed);
      } catch (e) {
        reject(new Error(`worker result unreadable: ${String(e).slice(0, 120)}`));
      }
    });
  });
}

async function measure(label: string, journalMode: string) {
  const dbPath = path.join(work, `${label}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = ${journalMode};`);
  db.exec(readFileSync(path.resolve("db/schema.sql"), "utf8"));
  db.exec(
    `INSERT OR IGNORE INTO clinic (id, name, address, phone, slug, working_hours, slot_minutes, tz)
     VALUES (1, 'load clinic', 'addr', '+201000000001', 'load', '{}', 30, 'Africa/Cairo')`,
  );
  db.close();

  const started = Date.now();
  const results = await Promise.all(Array.from({ length: workers }, () => runWorker(dbPath, journalMode)));
  const elapsed = (Date.now() - started) / 1000;
  const latencies = results.flatMap((r) => r.latencies);
  const errors = results.flatMap((r) => r.errors);
  const busy = errors.filter((e) => /busy|locked/i.test(e)).length;
  const rate = latencies.length / elapsed;
  const s = stats(latencies);
  // What that rate means for clinics: a busy clinic writes a handful of bookings an hour.
  const perClinicPerHour = 5;
  const clinicsAtHeadroom = (rate * 0.1 * 3600) / perClinicPerHour; // 10% of measured capacity
  console.log(
    JSON.stringify({
      label,
      journal_mode: journalMode,
      workers,
      seconds: Number(elapsed.toFixed(2)),
      writes: latencies.length,
      writes_per_second: Number(rate.toFixed(0)),
      latency_ms: { p50: Number(s.p50.toFixed(3)), p95: Number(s.p95.toFixed(3)), p99: Number(s.p99.toFixed(3)), max: Number(s.max.toFixed(1)) },
      busy_or_locked_errors: busy,
      other_errors: errors.length - busy,
      sample_error: errors[0] ?? null,
      clinics_supported_at_10pct_headroom: Math.round(clinicsAtHeadroom),
    }),
  );
  rmSync(dbPath, { force: true });
}

const only = process.env.SQLITE_LOAD_ONLY;
if (only !== "delete") await measure("wal-on-shipped", "WAL");
if (only !== "wal") await measure("wal-off", "DELETE");
rmSync(work, { recursive: true, force: true });
