import assert from "node:assert/strict";
import { test } from "node:test";
import { QueueOverflowError, TurnQueue } from "../src/turnQueue.js";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("a burst at one clinic does not hold up another clinic", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 1, maxConcurrentPerClinic: 1, maxQueuedPerClinic: 10 });
  const order: string[] = [];
  const gateA = deferred();

  // Clinic 1 already has one turn running, and two more waiting.
  const a1 = queue.run(1, async () => {
    order.push("a1-start");
    await gateA.promise;
    order.push("a1-end");
  });
  const a2 = queue.run(1, async () => {
    order.push("a2");
  });
  const a3 = queue.run(1, async () => {
    order.push("a3");
  });
  // Clinic 2 asks after clinic 1 is already backed up.
  const b1 = queue.run(2, async () => {
    order.push("b1");
  });

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["a1-start"], "only the first turn runs while the gate is closed");

  gateA.resolve();
  await Promise.all([a1, a2, a3, b1]);

  // Clinic 2 waits at most one turn of clinic 1, and never behind clinic 1's whole backlog.
  assert.equal(order.indexOf("b1") < order.indexOf("a3"), true, order.join(","));
  assert.deepEqual(order, ["a1-start", "a1-end", "a2", "b1", "a3"]);
});

test("two clinics alternate once both have a backlog", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 1, maxConcurrentPerClinic: 1, maxQueuedPerClinic: 10 });
  const order: string[] = [];
  const gate = deferred();
  const first = queue.run(1, async () => {
    await gate.promise;
  });
  const jobs = [
    queue.run(1, async () => void order.push("a1")),
    queue.run(2, async () => void order.push("b1")),
    queue.run(1, async () => void order.push("a2")),
    queue.run(2, async () => void order.push("b2")),
  ];
  gate.resolve();
  await first;
  await Promise.all(jobs);
  assert.deepEqual(order, ["a1", "b1", "a2", "b2"]);
});

test("a clinic never runs more turns at once than its cap", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 4, maxConcurrentPerClinic: 2, maxQueuedPerClinic: 10 });
  let live = 0;
  let peak = 0;
  const gates = [deferred(), deferred(), deferred()];
  const jobs = gates.map((g, i) =>
    queue.run(7, async () => {
      live += 1;
      peak = Math.max(peak, live);
      await g.promise;
      live -= 1;
      void i;
    }),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(peak, 2, "third turn waits for a slot");
  gates.forEach((g) => g.resolve());
  await Promise.all(jobs);
  assert.equal(queue.snapshot().running, 0);
});

test("a full clinic queue is refused, not queued forever", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 1, maxConcurrentPerClinic: 1, maxQueuedPerClinic: 2 });
  const gate = deferred();
  const running = queue.run(1, async () => {
    await gate.promise;
  });
  const waiting = queue.run(1, async () => {});
  await assert.rejects(() => queue.run(1, async () => {}), QueueOverflowError);
  gate.resolve();
  await Promise.all([running, waiting]);
  // The refusal does not poison the queue.
  await queue.run(1, async () => {});
});

test("a failed turn frees its slot", async () => {
  const queue = new TurnQueue({ maxConcurrentTotal: 1, maxConcurrentPerClinic: 1, maxQueuedPerClinic: 5 });
  await assert.rejects(
    () =>
      queue.run(1, async () => {
        throw new Error("model down");
      }),
    /model down/,
  );
  assert.equal(await queue.run(1, async () => "ok"), "ok");
});
