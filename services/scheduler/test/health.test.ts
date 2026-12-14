/**
 * T047 [Phase 8] — scheduler /health liveness probe (research.md R10).
 *
 * The scheduler is a cron worker whose only HTTP surface is the `/health` probe (compose
 * healthcheck + quickstart smoke). node:http, no framework.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createHealthServer } from "../src/health.js";

/** Boot the health server on an ephemeral port, run assertions, then close it. */
async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const server = createHealthServer(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((r) => server.close(() => r()));
  }
}

test("GET /health → 200 { status: 'ok' } (quickstart smoke)", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  });
});

test("unknown path → 404 (only /health exists)", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/not-a-route`);
    assert.equal(res.status, 404);
  });
});