/**
 * Load and concurrency, measured instead of claimed (2026-12-09).
 *
 * What this answers, honestly:
 *   1. In one engine process, can two patients grab the same slot? (must be exactly one winner)
 *   2. In one process, do several clinics booking at the same instant collide with each other?
 *      (they must not — each clinic owns its own slots)
 *   3. Under a burst of writes, what fails and how? (counts, not guesses)
 *   4. Two processes on the same SQLite file: what does the second one see?
 *
 *   npx tsx scripts/live-concurrency.ts            # in-process burst
 *   CHILD=1 CLINIC=2 npx tsx scripts/live-concurrency.ts   # child used by the multi-process run
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const work = mkdtempSync(path.join(tmpdir(), "hagz-conc-"));
const dbFile = process.env.SHARED_DB ?? path.join(work, "conc.db");
process.env.DB_PATH = dbFile;
process.env.INTERNAL_API_TOKEN = "conc-token";
process.env.PORTAL_SESSION_SECRET = "conc-portal-secret-0123456789abcdef";

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic, createClinic } = await import("../services/engine/src/db/clinic.js");
const { createAppointment, AppointmentConflictError, listAppointments } = await import(
  "../services/engine/src/db/appointment.js"
);

getDbInstance();
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const HOURS = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

function seed(name: string) {
  return upsertClinic({
    name,
    address: "شارع Test",
    phone: "+20227350000",
    working_hours: HOURS,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. تجريبي", specialty: "أسنان", working_hours: HOURS }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
}

const slot = (day: number, hour: number) =>
  `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;

function book(clinicId: number, phone: string, start: string) {
  const end = new Date(new Date(start).getTime() + 30 * 60_000).toISOString();
  return createAppointment({
    clinic_id: clinicId,
    phone,
    name: `patient-${phone.slice(-4)}`,
    start_at: start,
    end_at: end,
    status: "confirmed",
    doctor_name: "د. تجريبي",
  });
}

if (process.env.CHILD === "1") {
  // Multi-process child: hammer distinct slots in one clinic.
  const clinicId = Number(process.env.CLINIC);
  const base = Number(process.env.BASE ?? 0);
  let ok = 0;
  const errors: string[] = [];
  for (let i = 0; i < 15; i++) {
    const start = slot(20 + Math.floor(i / 10), 9 + (i % 10));
    try {
      book(clinicId, `+2010000${base}${String(i).padStart(3, "0")}`, start);
      ok++;
    } catch (e) {
      errors.push((e as Error).message.slice(0, 80));
    }
  }
  console.log(JSON.stringify({ ok, errors }));
  process.exit(0);
}

// upsertClinic always writes clinic id 1 (back-compat); extra tenants need createClinic.
const extra = (name: string, addr: string, phone: string) =>
  createClinic({
    name, address: addr, phone, working_hours: HOURS, slot_minutes: 30, tz: "Africa/Cairo",
    doctors: [{ name: "د. تجريبي", specialty: "أسنان", working_hours: HOURS }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
const A = seed("عيادة أ");
const B = extra("عيادة ب", "شارع B", "+20227350001");
const C = extra("عيادة ج", "شارع C", "+20227350002");
console.log("clinic ids:", A.id, B.id, C.id);

type Row = { case: string; attempted: number; booked: number; conflicts: number; otherErrors: string[]; ms: number };
const results: Row[] = [];

async function burst(label: string, jobs: Array<() => void>): Promise<Row> {
  const t0 = Date.now();
  let booked = 0;
  let conflicts = 0;
  const otherErrors: string[] = [];
  await Promise.all(
    jobs.map(
      (job) =>
        new Promise<void>((resolve) => {
          try {
            job();
            booked++;
          } catch (e) {
            if (e instanceof AppointmentConflictError || /overlap/i.test((e as Error).message)) conflicts++;
            else otherErrors.push((e as Error).message.slice(0, 90));
          }
          resolve();
        }),
    ),
  );
  const row = { case: label, attempted: jobs.length, booked, conflicts, otherErrors, ms: Date.now() - t0 };
  results.push(row);
  return row;
}

// 1. Eight patients, one slot, one clinic.
await burst(
  "same slot, one clinic, 8 patients at once",
  Array.from({ length: 8 }, (_, i) => () => book(A.id, `+2011111000${i}`, slot(15, 10))),
);

// 2. Three clinics, ten patients each, all at the same wall-clock minute.
await burst(
  "3 clinics x 10 patients, same instant",
  [A, B, C].flatMap((cl) =>
    Array.from({ length: 10 }, (_, i) => () => book(cl.id, `+2012222${cl.id}${String(i).padStart(3, "0")}`, slot(16, 10 + (i % 5)))),
  ),
);

// 3. Mixed burst: distinct slots, 45 writes back to back.
await burst(
  "45 distinct bookings across 3 clinics",
  [A, B, C].flatMap((cl) =>
    Array.from({ length: 15 }, (_, i) => () => book(cl.id, `+2013333${cl.id}${String(i).padStart(3, "0")}`, slot(17 + (i % 3), 9 + (i % 8)))),
  ),
);

// 3b. Volume: 300 distinct bookings, to see throughput and whether any write fails.
await burst(
  "300 distinct bookings in one process",
  Array.from({ length: 300 }, (_, i) => () => {
    const start = new Date(Date.UTC(2027, 0, 1, 0, 0, 0) + i * 30 * 60_000).toISOString();
    book(A.id, `+2014444${String(i).padStart(4, "0")}`, start);
  }),
);

const counts = [A, B, C].map((cl) => ({ clinic: cl.name, rows: listAppointments({ clinicId: cl.id }).length }));

// 4. Two extra processes on the same file, writing at the same time.
async function multiProcess(): Promise<{ processes: number; ok: number; errors: string[] }> {
  const runs = [1, 2, 3].map(
    (n) =>
      new Promise<{ ok: number; errors: string[] }>((resolve) => {
        const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/live-concurrency.ts"], {
          env: { ...process.env, CHILD: "1", SHARED_DB: dbFile, CLINIC: String([A.id, B.id, C.id][n - 1]), BASE: String(n) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", () => {
          try {
            const parsed = JSON.parse(out.trim().split("\n").pop() ?? "{}");
            resolve({ ok: parsed.ok ?? 0, errors: parsed.errors ?? [err.slice(0, 120)] });
          } catch {
            resolve({ ok: 0, errors: [err.slice(0, 160) || "no output"] });
          }
        });
      }),
  );
  const done = await Promise.all(runs);
  return {
    processes: done.length,
    ok: done.reduce((s, d) => s + d.ok, 0),
    errors: done.flatMap((d) => d.errors).slice(0, 6),
  };
}
const multi = await multiProcess();

console.log("\n=== single process ===");
for (const r of results) {
  console.log(
    `${r.case}: ${r.attempted} attempted, ${r.booked} booked, ${r.conflicts} conflicts, ` +
      `${r.otherErrors.length} other errors, ${r.ms}ms${r.otherErrors.length ? ` :: ${r.otherErrors[0]}` : ""}`,
  );
}
console.log("rows per clinic:", JSON.stringify(counts));
console.log("\n=== three processes on the same SQLite file ===");
console.log(`${multi.processes} processes, 45 writes attempted, ${multi.ok} succeeded, ${multi.errors.length ? multi.errors.length + " errors: " + multi.errors[0] : "no errors"}`);
