/**
 * Gateway → engine calls carry the shared secret (2026-12-09).
 *
 * The engine guards /internal with INTERNAL_API_TOKEN. The gateway resolved the clinic and
 * forwarded every inbound message WITHOUT the header, so a deployment that set the token (as
 * DEPLOYMENT.md instructs) answered every patient message with "clinic not found" and never
 * got a reply back. These tests hold both calls to the header.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { resolveClinicByPhoneNumberId } from "../src/resolveClinic.js";
import { forwardToEngine, normalizeMessage } from "../src/toEngine.js";
import type { InternalEvent, MessageCreated } from "@ai-front-desk/contracts";

const SECRET = "gateway-engine-secret";
const seen: Array<{ path: string; token: string }> = [];
let server: Server;
let baseUrl = "";

before(async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", token: String(req.headers["x-internal-token"] ?? "") });
    res.setHeader("content-type", "application/json");
    if ((req.url ?? "").startsWith("/internal/clinic/")) {
      res.end(JSON.stringify({ clinicId: 7, name: "عيادة الأمل", tz: "Africa/Cairo" }));
      return;
    }
    res.end(JSON.stringify({ reply: "أهلاً بيك" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ENGINE_URL = baseUrl;
});

after(async () => {
  delete process.env.INTERNAL_API_TOKEN;
  delete process.env.ENGINE_URL;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("clinic resolution sends the shared secret the engine requires", async () => {
  const clinic = await resolveClinicByPhoneNumberId("PNID-1", baseUrl);
  assert.equal(clinic?.id, 7, "the clinic did not resolve");
  const call = seen.find((c) => c.path === "/internal/clinic/PNID-1");
  assert.ok(call, "no resolve call reached the engine");
  assert.equal(call!.token, SECRET, "inbound routing would 401 on a deployment with a token set");
});

test("forwarding a patient message sends the shared secret the engine requires", async () => {
  const payload = normalizeMessage(
    { from: "201012345678@c.us", body: "عايز أحجز", type: "chat", timestamp: 1765000000 },
    7,
  );
  const event = { type: "message.created", payload } as InternalEvent<MessageCreated>;
  const reply = await forwardToEngine(event);
  assert.equal(reply.reply, "أهلاً بيك");
  const call = seen.find((c) => c.path === "/internal/event");
  assert.ok(call, "no forward call reached the engine");
  assert.equal(call!.token, SECRET, "the bot would answer nothing on a deployment with a token set");
});
