/**
 * Where does this actually break? (2026-12-13)
 *
 * The 50-clinic run answered "does it hold 50". This answers "what is the ceiling, and what binds
 * first" — measured, not assumed, for each route separately.
 *
 *   QR route:      launches real headless Chrome instances the way a clinic's session does, and
 *                  reads their RSS from the process tree. Memory is the wall on this route.
 *   Cloud route:   no resident browser. The walls are our own turn slots (latency) and the model
 *                  provider's requests per minute (throughput).
 *   Queue curve:   for 4, 8, 16 and 32 slots, the clinic count at which the worst patient waits
 *                  more than 10 seconds, at a realistic message rate and at a busy one.
 *
 * Usage: npx tsx scripts/ceiling.ts [--sessions 3]
 */
import { spawn, execSync } from "node:child_process";
import { TurnQueue } from "../services/engine/src/turnQueue.js";

const args = process.argv.slice(2);
const sessions = args.includes("--sessions") ? Number(args[args.indexOf("--sessions") + 1]) : 3;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** RSS of a process and all of its children, in MB. */
function treeRssMb(pid: number): number {
  try {
    const out = execSync(`ps -o rss= --pid ${pid} --ppid ${pid} 2>/dev/null | awk '{s+=$1} END {print s+0}'`, {
      encoding: "utf8",
    }).trim();
    return Number(out || 0) / 1024;
  } catch {
    return 0;
  }
}

// ── QR route: one Chrome per clinic number ─────────────────────────────────
async function measureChrome() {
  const pids: number[] = [];
  for (let i = 0; i < sessions; i += 1) {
    const dir = `/tmp/ceiling-profile-${process.pid}-${i}`;
    const child = spawn(
      "/opt/google/chrome/chrome",
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        `--user-data-dir=${dir}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      { stdio: "ignore", detached: true },
    );
    child.unref();
    if (child.pid) pids.push(child.pid);
    await sleep(1200);
  }
  await sleep(2500);
  const rss = pids.map((pid) => treeRssMb(pid));
  const perSession = rss.reduce((a, b) => a + b, 0) / Math.max(1, rss.length);
  for (const pid of pids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  return { sessions: pids.length, rss_per_session_mb: Math.round(perSession), detail: rss.map((r) => Math.round(r)) };
}

// ── Cloud route: the queue curve ──────────────────────────────────────────
/** One clinic's messages per hour: a busy clinic answers a handful of patients an hour. */
const RATES = [
  { label: "normal (10 msgs/hour/clinic)", perClinicPerHour: 10 },
  { label: "busy (60 msgs/hour/clinic)", perClinicPerHour: 60 },
];
const MODEL_SECONDS = 2.5;

async function queueCurve(slots: number, clinics: number, perClinicPerHour: number, seconds = 6) {
  const queue = new TurnQueue({ maxConcurrentTotal: slots, maxConcurrentPerClinic: 2, maxQueuedPerClinic: 1000 });
  const arrivals = (clinics * perClinicPerHour) / 3600; // per second
  const waits: number[] = [];
  const started = Date.now();
  const work: Promise<void>[] = [];
  let n = 0;
  // Poisson arrivals at the clinic level, each turn costing a model call.
  while ((Date.now() - started) / 1000 < seconds) {
    const batch = arrivals * 0.05; // expected arrivals in this 50 ms tick
    let count = Math.floor(batch);
    if (Math.random() < batch - count) count += 1;
    for (let i = 0; i < count; i += 1) {
      const submitted = Date.now();
      const clinic = 1 + (n % clinics);
      n += 1;
      work.push(
        queue
          .run(
            clinic,
            async () => {
              waits.push(Date.now() - submitted);
              await sleep(MODEL_SECONDS * 1000);
            },
            `${clinic}:${n}`,
          )
          .catch(() => undefined),
      );
    }
    await sleep(50);
  }
  await Promise.all(work);
  const s = waits.sort((a, b) => a - b);
  const p95 = s.length ? s[Math.min(s.length - 1, Math.floor(0.95 * s.length))] : 0;
  return { turns: s.length, p95_ms: Math.round(p95), max_ms: Math.round(s[s.length - 1] ?? 0) };
}

const chrome = await measureChrome();
console.log(
  JSON.stringify({
    route: "qr",
    ...chrome,
    // A normal VPS: 4 GB usable for the app, 8 GB, 16 GB. Leave 1 GB for everything else.
    clinics_at_4gb: Math.floor(((4 - 1) * 1024) / chrome.rss_per_session_mb),
    clinics_at_8gb: Math.floor(((8 - 1) * 1024) / chrome.rss_per_session_mb),
    clinics_at_16gb: Math.floor(((16 - 1) * 1024) / chrome.rss_per_session_mb),
    if_idle_sessions_stop: "resident Chromes = clinics with a patient talking right now, not all clinics",
  }),
);

for (const rate of RATES) {
  for (const slots of [4, 8, 16, 32]) {
    // Find the clinic count where p95 crosses 10 seconds, by doubling.
    let clinics = 5;
    let last = { clinics: 0, p95_ms: 0 };
    while (clinics <= 4000) {
      const r = await queueCurve(slots, clinics, rate.perClinicPerHour, 4);
      last = { clinics, p95_ms: r.p95_ms };
      if (r.p95_ms > 10_000) break;
      clinics *= 2;
    }
    console.log(JSON.stringify({ route: "cloud", rate: rate.label, slots, p95_over_10s_at_clinics: last.clinics, p95_ms: last.p95_ms }));
  }
}
