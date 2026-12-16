/**
 * The queue curve: how many clinics before a patient waits more than ten seconds.
 *
 * Capacity is arithmetic — slots divided by the model's seconds per call — and the wait at a given
 * load is measured with the real queue. This reports, for 4, 8, 16 and 32 slots, the clinic count
 * at which the worst patient's p95 wait crosses ten seconds at two realistic message rates.
 *
 * Usage: npx tsx scripts/queue-ceiling.ts
 */
import { TurnQueue } from "../services/engine/src/turnQueue.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MODEL_SECONDS = 2.5;
// Time is compressed by this factor so a 3-second window holds hundreds of turns instead of four.
// The queue is scale-invariant: 4 slots serving 25 ms calls behaves like 4 slots serving 2.5 s calls
// at 1/100 the arrival rate, so every measured wait is multiplied back by this factor.
const SPEEDUP = 100;
const SCALED_SERVICE_MS = (MODEL_SECONDS * 1000) / SPEEDUP;

const RATES = [
  { label: "normal: 10 messages/hour/clinic", perHour: 10 },
  { label: "busy: 60 messages/hour/clinic", perHour: 60 },
];

async function measure(slots: number, clinics: number, perClinicPerHour: number, seconds = 3) {
  const queue = new TurnQueue({ maxConcurrentTotal: slots, maxConcurrentPerClinic: 2, maxQueuedPerClinic: 100000 });
  const arrivalsPerSecond = ((clinics * perClinicPerHour) / 3600) * SPEEDUP;
  const waits: number[] = [];
  const started = Date.now();
  const work: Promise<void>[] = [];
  let n = 0;
  while ((Date.now() - started) / 1000 < seconds) {
    const expected = arrivalsPerSecond * 0.05;
    let count = Math.floor(expected);
    if (Math.random() < expected - count) count += 1;
    for (let i = 0; i < count; i += 1) {
      const submitted = Date.now();
      const clinic = 1 + (n % Math.max(1, clinics));
      n += 1;
      work.push(
        queue
          .run(
            clinic,
            async () => {
              waits.push(Date.now() - submitted);
              await sleep(SCALED_SERVICE_MS);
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
  return { turns: s.length, p95: Math.round((s[Math.min(s.length - 1, Math.floor(0.95 * s.length))] ?? 0) * SPEEDUP) };
}

for (const rate of RATES) {
  for (const slots of [4, 8, 16, 32]) {
    const capacityPerSecond = slots / MODEL_SECONDS;
    // Little's law with a queue: p95 crosses ten seconds when the offered load approaches capacity.
    // 0.9 of capacity is the knee; measure it rather than assert it.
    const clinicsAtKnee = Math.max(1, Math.round(((capacityPerSecond * 0.9) * 3600) / rate.perHour));
    const atKnee = await measure(slots, clinicsAtKnee, rate.perHour);
    const atCapacity = Math.round((capacityPerSecond * 3600) / rate.perHour);
    console.log(
      JSON.stringify({
        rate: rate.label,
        slots,
        turns_per_second_capacity: Number(capacityPerSecond.toFixed(2)),
        clinics_at_full_capacity: atCapacity,
        measured_p95_ms_at_90pct: atKnee.p95,
        clinics_measured: clinicsAtKnee,
        turns_measured: atKnee.turns,
      }),
    );
  }
}
