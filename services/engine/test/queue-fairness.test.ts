/**
 * Fairness under load (2026-12-13).
 *
 * The queue is the only thing standing between one clinic's burst and every other clinic's
 * patients, so these are the invariants the 50-clinic answer rests on:
 *   - many clinics at once all get served, and none is starved by another;
 *   - a clinic that floods is refused at its cap (the caller answers with the apology line) rather
 *     than growing without bound or dropping messages silently;
 *   - one conversation is served one turn at a time, so two messages in a row cannot answer out of
 *     order or overwrite each other;
 *   - different conversations at the same clinic still run side by side.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { QueueOverflowError, TurnQueue } from "../src/turnQueue.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("50 clinics at once: every turn is served and no clinic is starved", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 4, maxConcurrentPerClinic: 2, maxQueuedPerClinic: 20 });
  const waits: number[] = [];
  const refused: number[] = [];
  const work: Promise<void>[] = [];
  for (let clinic = 1; clinic <= 50; clinic += 1) {
    for (let i = 0; i < 2; i += 1) {
      const submitted = Date.now();
      work.push(
        queue
          .run(
            clinic,
            async () => {
              waits.push(Date.now() - submitted);
              await sleep(10);
            },
            `${clinic}:+2010000${clinic}${i}`,
          )
          .catch((err) => {
            if (err instanceof QueueOverflowError) refused.push(clinic);
            else throw err;
          }),
      );
    }
  }
  await Promise.all(work);

  assert.equal(refused.length, 0, `nobody is refused at this size: ${refused.length}`);
  assert.equal(waits.length, 100, "every turn ran");
  assert.ok(Math.max(...waits) < 2000, `the worst wait stays small with a fast model: ${Math.max(...waits)}ms`);
  assert.deepEqual(queue.snapshot(), { running: 0, waiting: 0, clinics: 0 }, "the queue drains");
});

test("one clinic flooding does not delay the others", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 4, maxConcurrentPerClinic: 2, maxQueuedPerClinic: 20 });
  const quietWaits: number[] = [];
  const work: Promise<void>[] = [];

  // The flood arrives first and keeps arriving.
  for (let i = 0; i < 40; i += 1) {
    work.push(queue.run(1, () => sleep(10), `1:+201000011${i}`).catch(() => undefined));
  }
  // Ten quiet clinics, one patient each, a moment later.
  await sleep(1);
  for (let clinic = 2; clinic <= 11; clinic += 1) {
    const submitted = Date.now();
    work.push(
      queue
        .run(
          clinic,
          async () => {
            quietWaits.push(Date.now() - submitted);
            await sleep(10);
          },
          `${clinic}:+2010000${clinic}`,
        )
        .catch(() => undefined),
    );
  }
  await Promise.all(work);

  assert.equal(quietWaits.length, 10, "every quiet clinic was served");
  assert.ok(Math.max(...quietWaits) < 800, `a stranger's burst does not hold them long: ${Math.max(...quietWaits)}ms`);
  assert.deepEqual(queue.snapshot(), { running: 0, waiting: 0, clinics: 0 });
});

test("a clinic past its queue cap is refused, not silently dropped", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 2, maxConcurrentPerClinic: 1, maxQueuedPerClinic: 3 });
  const work: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  for (let i = 0; i < 8; i += 1) {
    work.push(queue.run(1, () => sleep(20), `1:+201000099${i}`).catch((err) => errors.push(err)));
  }
  await Promise.all(work);

  assert.ok(errors.length > 0, "the excess is refused");
  assert.ok(
    errors.every((err) => err instanceof QueueOverflowError),
    "and refused with the overflow error the caller turns into an apology line",
  );
});

test("one conversation is served one turn at a time", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 4, maxConcurrentPerClinic: 2 });
  let inFlight = 0;
  let maxInFlight = 0;
  const order: number[] = [];
  const turn = (n: number) =>
    queue.run(
      1,
      async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(n);
        await sleep(15);
        inFlight -= 1;
      },
      "1:+201000000001",
    );
  await Promise.all([turn(1), turn(2), turn(3)]);

  assert.equal(maxInFlight, 1, "two messages from the same patient never run at the same time");
  assert.deepEqual(order, [1, 2, 3], "and they answer in the order they were sent");
});

test("different conversations at one clinic still run side by side", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 4, maxConcurrentPerClinic: 2 });
  let inFlight = 0;
  let maxInFlight = 0;
  const turn = (phone: string) =>
    queue.run(
      1,
      async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(20);
        inFlight -= 1;
      },
      `1:${phone}`,
    );
  await Promise.all([turn("+201000000001"), turn("+201000000002")]);

  assert.equal(maxInFlight, 2, "the clinic keeps its two slots: serialising a conversation must not serialise the clinic");
});
