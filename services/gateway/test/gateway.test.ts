/**
 * T014 [US1] — gateway normalization + engine forwarding (contracts/wa-events.md)
 *
 * Contract-first (fail-first): imports `../src/toEngine.js` (created in US1 impl).
 * Pure logic + HTTP (no native binding) -> runs on the local Windows box once T026 lands.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:http";

import { messageCreatedSchema } from "@ai-front-desk/contracts";
import { normalizeMessage, forwardToEngine } from "../src/toEngine.js";

/** A whatsapp-web.js-shaped raw message (what the gateway listens to). */
function waText(from: string, body: string, ts = 1_752_000_000): Record<string, unknown> {
  return { from, body, hasMedia: false, type: "chat", timestamp: ts };
}

test("normalizeMessage: a text in is a text, non-media DTO (wa-events.md)", () => {
  const dto = normalizeMessage(waText("+201012345678", "عايز أحجز كشف"));
  const parsed = messageCreatedSchema.safeParse(dto);
  assert.equal(parsed.success, true, "normalized event must satisfy the message.created DTO");
  const v = parsed.data;
  assert.equal(v.phone, "+201012345678");
  assert.equal(v.msgText, "عايز أحجز كشف");
  assert.equal(v.isMedia, false);
  assert.equal(v.kind, "text");
  assert.ok(v.ts, "event is timestamped");
});

test("normalize a media in -> flagged media, no text payload, no LLM-bound content", () => {
  const dto = normalizeMessage({ from: "+201099999999", hasMedia: true, type: "image", timestamp: 1_752_000 });
  const parsed = messageCreatedSchema.safeParse(dto);
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.isMedia, true);
  assert.equal(parsed.data.kind, "image");
  assert.equal(parsed.data.msgText, undefined, "media carries no message text (FR-22 blocks LLM)");
});

test("forwardToEngine posts the internal DTO and returns the engine {reply}", async () => {
  const engine = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ reply: "تم تأكيد موعدك" }));
  });
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  const { port } = engine.address() as AddressInfo;
  process.env.ENGINE_URL = `http://127.0.0.1:${port}`;

  try {
    const reply = await forwardToEngine({
      type: "message.created",
      payload: messageCreatedSchema.parse({
        phone: "201012345678",
        msgText: "عايز أحجز كشف",
        isMedia: false,
        kind: "text",
        ts: "2026-08-08T09:00:00Z",
      }),
    });
    assert.equal(reply.reply, "تم تأكيد موعدك");
  } finally {
    await new Promise<void>((r) => engine.close(() => r()));
  }
});