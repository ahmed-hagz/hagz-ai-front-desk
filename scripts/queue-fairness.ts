/**
 * Fairness under load — the 50-clinic question, answered without a model.
 *
 * The queue is pure code, so this measures the architecture rather than a provider: a controllable
 * delay stands in for the model call, and every turn's wait (submit -> start) is recorded per
 * clinic.
 *
 *   A. 50 clinics, each with a few patients, all at once.
 *   B. One clinic floods while quiet clinics send one message each: does the flood delay them?
 *   C. Two messages from the SAME conversation: do they overlap, and can they answer out of order?
 *   D. A model call that never returns: does it hold a slot forever?
 *
 * Usage: npx tsx scripts/queue-fairness.ts
 */
import { TurnQueue, QueueOverflowError } from "../services/engine/src/turnQueue.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function stats(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => (s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor(q * s.length))]);
  return { n: s.length, p50: at(0.5), p95: at(0.95), max: s[s.length - 1] ?? 0 };
}

interface Turn {
  clinic: number;
  phone: string;
  seq: number;
  submitted: number;
  started: number;
  finished: number;
}

async function runScenario(
  label: string,
  opts: { clinics: number; perClinic: number; delayMs: number; floodClinic?: number; floodCount?: number; sameConversation?: boolean; hung?: boolean },
) {
  const queue = new TurnQueue({ maxConcurrentTotal: 4, maxConcurrentPerClinic: 2, maxQueuedPerClinic: 20 });
  const turns: Turn[] = [];
  const overflow: number[] = [];
  const startedAt = Date.now();
  let seq = 0;

  const one = async (clinic: number, phone: string) => {
    const t: Turn = { clinic, phone, seq: seq++, submitted: Date.now() - startedAt, started: -1, finished: -1 };
    turns.push(t);
    try {
      await queue.run(clinic, async () => {
        t.started = Date.now() - startedAt;
        if (opts.hung && clinic === 1) {
          // A provider that accepts the connection and never answers: only the engine's own turn
          // budget can end this. Here it is simulated as an 8s hang.
          await sleep(8_000);
        } else {
          await sleep(opts.delayMs);
        }
        t.finished = Date.now() - startedAt;
      }, `${clinic}:${phone}`);
    } catch (err) {
      if (err instanceof QueueOverflowError) overflow.push(clinic);
      else throw err;
    }
  };

  const work: Promise<void>[] = [];
  if (opts.sameConversation) {
    // Two messages from one patient, back to back.
    work.push(one(1, "+201000000001"), one(1, "+201000000001"));
  } else {
    for (let c = 1; c <= opts.clinics; c += 1) {
      for (let i = 0; i < opts.perClinic; i += 1) work.push(one(c, `+2010000${c}${i}`));
    }
    if (opts.floodClinic) {
      for (let i = 0; i < (opts.floodCount ?? 40); i += 1) work.push(one(opts.floodClinic, `+2010000${opts.floodClinic}9${i}`));
    }
  }
  await Promise.all(work);

  const waits = turns.filter((t) => t.started >= 0).map((t) => t.started - t.submitted);
  const perClinic = new Map<number, number[]>();
  for (const t of turns) {
    if (t.started < 0) continue;
    const list = perClinic.get(t.clinic) ?? [];
    list.push(t.started - t.submitted);
    perClinic.set(t.clinic, list);
  }
  let worst = { clinic: 0, wait: -1 };
  for (const [clinic, list] of perClinic) {
    const w = Math.max(...list);
    if (w > worst.wait) worst = { clinic, wait: w };
  }
  const overlap = turns.some((a, i) =>
    turns.some((b, j) => i !== j && a.phone === b.phone && a.started >= 0 && b.started >= 0 && a.started < b.started && b.started < a.finished),
  );
  const ordered = turns.every((t, i) => i === 0 || turns[i - 1].started <= t.started || turns[i - 1].clinic !== t.clinic);

  console.log(
    JSON.stringify({
      scenario: label,
      turns: turns.length,
      overflow_refused: overflow.length,
      all_started: turns.every((t) => t.started >= 0),
      global: stats(waits),
      worst_clinic: worst,
      per_clinic_p95_max: Math.max(0, ...[...perClinic.values()].map((l) => stats(l).p95)),
      same_conversation_overlap: overlap,
      fifo_start_order_per_clinic: ordered,
      running_left: queue.snapshot(),
    }),
  );
}

await runScenario("A: 50 clinics x 3 patients, 80ms model", { clinics: 50, perClinic: 3, delayMs: 80 });
await runScenario("B: 1 clinic floods 40 turns + 10 quiet clinics", { clinics: 10, perClinic: 1, delayMs: 80, floodClinic: 1, floodCount: 40 });
await runScenario("C: two messages from one conversation", { clinics: 1, perClinic: 0, delayMs: 120, sameConversation: true });
await runScenario("D: one hung model call among 8 turns", { clinics: 8, perClinic: 1, delayMs: 40, hung: true });
