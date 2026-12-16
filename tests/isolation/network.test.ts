/**
 * The suite's isolation contract. These assertions fail if the tests were run outside
 * `scripts/test-offline.sh`, so a runner that skips the namespace cannot pass quietly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import { networkInterfaces } from "node:os";
import { execFileSync } from "node:child_process";

function attempt(host: string, port: number, timeoutMs = 2500): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.on("error", () => {});
    const done = (code: string) => { socket.destroy(); resolve(code); };
    socket.setTimeout(timeoutMs, () => done("timeout"));
    socket.once("connect", () => done("connected"));
    socket.once("error", (err: NodeJS.ErrnoException) => done(err.code ?? "error"));
  });
}

test("the test process has no network address except loopback", () => {
  const addresses = Object.entries(networkInterfaces())
    .flatMap(([name, list]) => (list ?? []).map((i) => ({ name, ...i })))
    .filter((i) => !i.internal);
  assert.deepEqual(addresses, [], `non-loopback addresses present: ${addresses.map((a) => a.address).join(", ")}`);
});

test("an external TCP target is unreachable", async () => {
  assert.equal(await attempt("1.1.1.1", 443), "ENETUNREACH");
  const meta = await attempt("graph.facebook.com", 443).catch(() => "error");
  assert.notEqual(meta, "connected", "a test reached Meta's Graph endpoint");
});

test("the host's production gateway ports are unreachable from the suite", async () => {
  for (const port of [3000, 3010, 3030]) {
    const result = await attempt("127.0.0.1", port);
    assert.notEqual(result, "connected", `port ${port} accepted a test connection`);
  }
});

test("loopback fixture servers still work, and a child process stays isolated", async () => {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    assert.equal(await attempt("127.0.0.1", port), "connected");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  const child = execFileSync(process.execPath, ["-e", `
    const net = require("node:net");
    const s = net.connect({ host: "1.1.1.1", port: 443 });
    s.on("connect", () => { console.log("connected"); process.exit(0); });
    s.on("error", (e) => { console.log(e.code); process.exit(0); });
  `], { encoding: "utf8", timeout: 5000 }).trim();
  assert.notEqual(child, "connected", "a child process escaped the test network namespace");
});
