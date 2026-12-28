/**
 * Per-clinic turn queue (2026-12-09).
 *
 * Every patient message costs one model call, and a model call is slow and rate-limited. Without a
 * queue, a burst at one clinic occupies the engine's turns ahead of every other clinic: the second
 * clinic's patient waits behind a stranger's traffic. With one shared queue and no fairness, the
 * same thing happens in order.
 *
 * This queue runs turns round-robin across clinics, with a per-clinic cap and a total cap, so a
 * burst at one clinic only ever delays that clinic's own patients. A clinic that floods the queue
 * past `maxQueuedPerClinic` is refused rather than allowed to grow without bound; the caller turns
 * that refusal into a holding reply instead of a crash.
 */
export class QueueOverflowError extends Error {
    clinicId;
    constructor(clinicId) {
        super(`turn queue for clinic ${clinicId} is full`);
        this.clinicId = clinicId;
        this.name = "QueueOverflowError";
    }
}
function positiveInt(raw, fallback) {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}
export class TurnQueue {
    queues = new Map();
    /** Clinics with waiting work, in the order they will be served. Rotates on every start. */
    order = [];
    running = 0;
    runningPerClinic = new Map();
    /** Conversations with a turn in flight: one conversation is served one turn at a time. */
    runningKeys = new Set();
    total;
    perClinic;
    maxQueued;
    constructor(opts = {}) {
        this.total = opts.maxConcurrentTotal ?? positiveInt(process.env.TURN_QUEUE_TOTAL, 4);
        this.perClinic = opts.maxConcurrentPerClinic ?? positiveInt(process.env.TURN_QUEUE_PER_CLINIC, 2);
        this.maxQueued = opts.maxQueuedPerClinic ?? positiveInt(process.env.TURN_QUEUE_MAX_PER_CLINIC, 20);
    }
    /** Waiting plus running turns for one clinic. */
    pending(clinicId) {
        return (this.queues.get(clinicId)?.length ?? 0) + (this.runningPerClinic.get(clinicId) ?? 0);
    }
    /** Snapshot for tests and logs. */
    snapshot() {
        let waiting = 0;
        for (const q of this.queues.values())
            waiting += q.length;
        return { running: this.running, waiting, clinics: this.order.length };
    }
    /**
     * `key` is the conversation (clinic + patient). Two turns of one conversation never run at the
     * same time: a patient who sends two messages in a row would otherwise have both read the same
     * state and answer out of order, and the second could overwrite the first's booking (2026-12-13).
     */
    run(clinicId, work, key) {
        if (this.pending(clinicId) >= this.maxQueued) {
            return Promise.reject(new QueueOverflowError(clinicId));
        }
        return new Promise((resolve, reject) => {
            const task = {
                key,
                start: () => {
                    this.running += 1;
                    if (task.key)
                        this.runningKeys.add(task.key);
                    this.runningPerClinic.set(clinicId, (this.runningPerClinic.get(clinicId) ?? 0) + 1);
                    void (async () => {
                        try {
                            resolve(await work());
                        }
                        catch (err) {
                            reject(err);
                        }
                        finally {
                            this.running -= 1;
                            if (task.key)
                                this.runningKeys.delete(task.key);
                            const left = (this.runningPerClinic.get(clinicId) ?? 1) - 1;
                            if (left <= 0)
                                this.runningPerClinic.delete(clinicId);
                            else
                                this.runningPerClinic.set(clinicId, left);
                            this.pump();
                        }
                    })();
                },
            };
            const q = this.queues.get(clinicId) ?? [];
            q.push(task);
            this.queues.set(clinicId, q);
            if (!this.order.includes(clinicId))
                this.order.push(clinicId);
            this.pump();
        });
    }
    pump() {
        while (this.running < this.total && this.order.length > 0) {
            let started = false;
            for (let i = 0; i < this.order.length; i += 1) {
                const clinicId = this.order[i];
                if ((this.runningPerClinic.get(clinicId) ?? 0) >= this.perClinic)
                    continue;
                const q = this.queues.get(clinicId);
                if (!q || q.length === 0) {
                    this.queues.delete(clinicId);
                    this.order.splice(i, 1);
                    i -= 1;
                    continue;
                }
                const head = q[0];
                // This conversation already has a turn in flight: wait, keeping its own order.
                if (head.key && this.runningKeys.has(head.key))
                    continue;
                const task = q.shift();
                if (q.length === 0) {
                    this.queues.delete(clinicId);
                    this.order.splice(i, 1);
                }
                else {
                    // Rotate to the back: the next start goes to another clinic first.
                    this.order.splice(i, 1);
                    this.order.push(clinicId);
                }
                task.start();
                started = true;
                break;
            }
            if (!started)
                return;
        }
    }
}
export const turnQueue = new TurnQueue();
