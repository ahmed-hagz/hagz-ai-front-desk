import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import path from "node:path";
import { tmpdir } from "node:os";
import request from "supertest";
import { createApp } from "../src/server.js";
import { createInboundLimits, INBOUND_BODY_LIMIT, MAX_MEDIA_BYTES, mediaTooLarge } from "../src/inboundLimits.js";
import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic } from "../src/db/clinic.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-inbound-limit-"));
const token = "inbound-test-token-01234567890123456789";
process.env.INTERNAL_API_TOKEN = token;
process.env.DB_PATH = path.join(work, "limits.db");
const app = createApp();
const payload = (phone: string, extras = {}) => ({
  type: "message.created",
  payload: { clinic_id: 1, phone, msgText: "Hi", isMedia: false, kind: "text", ts: new Date().toISOString(), ...extras },
});
const event = (phone: string, extras = {}) => request(app).post("/internal/event")
  .set("x-internal-token", token).send(payload(phone, extras));
let whisper: Server;
let uploads = 0;
let otherClinicId = 0;
let thirdClinicId = 0;
let releaseWhisper: (() => void) | undefined;
let notifyTwo: (() => void) | undefined;
const waiting = new Promise<void>(resolve => { notifyTwo = resolve; });
const gate = new Promise<void>(resolve => { releaseWhisper = resolve; });

before(async () => {
  bootstrapClinic();
  otherClinicId = createClinic({ name: "Clinic B", phone: "+201000000050", address: "Test", working_hours: {}, tz: "Africa/Cairo" }).id;
  thirdClinicId = createClinic({ name: "Clinic C", address: "Test", working_hours: {}, tz: "Africa/Cairo" }).id;
  whisper = createServer(async (req, res) => {
    req.resume();
    req.on("end", async () => {
      uploads++;
      if (uploads === 2) notifyTwo?.();
      await gate;
      res.setHeader("Content-Type", "application/json");
      res.end('{"text":"Hi"}');
    });
  });
  await new Promise<void>(resolve => whisper.listen(0, "127.0.0.1", resolve));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(whisper.address() as { port: number }).port}`;
});

after(() => {
  releaseWhisper?.();
  whisper?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("bucket refills monotonically and keys by tenant and canonical sender", () => {
  let t = 0;
  const limits = createInboundLimits(() => t);
  for (let i = 0; i < 30; i++) assert.equal(limits.take(1, "+201000000012", false), 0);
  assert.equal(limits.take(1, "201000000012@c.us", false), 2);
  assert.equal(limits.take(2, "201000000012@c.us", false), 0);
  assert.equal(limits.take(1, "201000000012@lid", false), 0);
  for (let i = 0; i < 3; i++) assert.equal(limits.take(1, "+201000000012", true), 0);
  assert.equal(limits.take(1, "201000000012", true), 30);
  t += 5_000;
  assert.equal(limits.take(1, "201000000012", false), 0);
  assert.equal(limits.take(1, "201000000012", true), 25);
  t += 25_000;
  assert.equal(limits.take(1, "201000000012", true), 0);
});

test("one sender's text burst is refused before logging; media budget is separate", async () => {
  const phone = "201000000021";
  for (let i = 0; i < 30; i++) await event(phone).expect(200);
  const limited = await event(`${phone}@c.us`).expect(429);
  assert.equal(limited.body.error, "sender_rate_limited");
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  const db = getDbInstance();
  assert.equal((db.prepare("SELECT count(*) n FROM message_log WHERE phone=?").get(phone) as { n:number }).n, 60);
  for (let i = 0; i < 3; i++) await event(phone, { kind: "image", isMedia: true }).expect(200);
  await event(phone, { kind: "image", isMedia: true }).expect(429);
  assert.equal((db.prepare("SELECT count(*) n FROM notification WHERE phone=?").get(phone) as { n:number }).n, 3);
  await event("201000000022").expect(200);
});

test("body and estimated decoded-media limits return 413 before transcription", async () => {
  assert.equal(mediaTooLarge(Buffer.alloc(MAX_MEDIA_BYTES).toString("base64")), false);
  const mediaBase64 = Buffer.alloc(MAX_MEDIA_BYTES + 1).toString("base64");
  assert.equal(mediaTooLarge(mediaBase64), true);
  const before = uploads;
  const r = await event("201000000031", { kind: "voice", isMedia: true, mediaBase64 }).expect(413);
  assert.equal(r.body.error, "payload_too_large");
  assert.equal(uploads, before);
  // Reject a declared oversized body without receiving the declared bytes.
  const listener = app.listen(0, "127.0.0.1");
  try {
    if (!listener.listening) await new Promise<void>(r => listener.once("listening", r));
    const oversized = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: (listener.address() as {port:number}).port,
        path: "/internal/event", method: "POST", headers: { "x-internal-token": token,
          "content-type":"application/json", "content-length": INBOUND_BODY_LIMIT + 1 } }, res => {
        res.resume(); resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(oversized, 413);
  } finally { listener.close(); }
});

test("two busy clinics do not take the third clinic's media capacity", { timeout: 10_000 }, async () => {
  const voice = { kind: "voice", isMedia: true, mediaBase64: Buffer.alloc(110_000).toString("base64") };
  const requests = [event("201000000041", voice).then(r => r), event("201000000042", voice).then(r => r)];
  const waitForUploads = async (n: number) => {
    for (let i = 0; i < 100 && uploads < n; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(uploads, n);
  };
  try {
    await waiting;
    assert.equal((await event("201000000043", voice).expect(429)).body.error, "media_busy");
    assert.equal((await event("201000000043", { ...voice, mediaBase64: "AA==" }).expect(429)).body.error, "media_busy");
    requests.push(event("201000000044", { ...voice, clinic_id: otherClinicId }).then(r => r));
    requests.push(event("201000000045", { ...voice, clinic_id: otherClinicId }).then(r => r));
    await waitForUploads(4);
    requests.push(event("201000000046", { ...voice, clinic_id: thirdClinicId }).then(r => r));
    await waitForUploads(5);
    await event("201000000047").expect(200);
  } finally { releaseWhisper?.(); await Promise.allSettled(requests); }
  for (const r of await Promise.all(requests)) { assert.equal(r.status, 200); assert.match(r.body.reply, /^Hi/); }
  await event("201000000048", voice).expect(200);
  assert.equal(uploads, 6);
});

test("trickling large requests time out and release their pre-parse permits", { timeout: 5_000 }, async () => {
  const server = createApp({ inboundUploadDeadlineMs: 500 }).listen(0, "127.0.0.1");
  try {
    if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as {port:number}).port;
    const slow = () => new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/internal/event", method: "POST",
        headers: { "x-internal-token": token, "content-type": "application/json", "content-length": 200_000 } }, res => {
        clearInterval(trickle);
        res.resume(); resolve(res.statusCode);
      });
      const trickle = setInterval(() => { if (!req.destroyed) req.write(" "); }, 35);
      req.on("error", err => { clearInterval(trickle); reject(err); });
      req.write("{");
    });
    const inflight = Promise.all(Array.from({length: 6}, slow));
    await new Promise(resolve => setTimeout(resolve, 80));
    const voice = { kind: "voice", isMedia: true, mediaBase64: Buffer.alloc(110_000).toString("base64") };
    const send = () => request(server).post("/internal/event").set("x-internal-token", token).send(payload("201000000049", voice));
    try { await send().expect(429); }
    finally { assert.deepEqual(await inflight, Array(6).fill(408)); }
    await send().expect(200);
  } finally { server.close(); }
});

test("no clinic id or unknown phone mapping never falls back to a seeded tenant", async () => {
  await event("201000000051", { clinic_id: undefined }).expect(400, { error: "clinic_id required" });
  await event("201000000051", { clinic_id: 999 }).expect(400, { error: "clinic_id unknown" });
  await request(app).get("/internal/clinic/unmapped").set("x-internal-token", token).expect(404);
  await request(app).post("/internal/event").send(payload("201000000051")).expect(401);
  assert.equal((getDbInstance().prepare("SELECT count(*) n FROM message_log WHERE phone=?").get("201000000051") as { n:number }).n, 0);
});
