/**
 * An empty body never makes the bot speak first — 2026-12-17 live incident.
 *
 * A freshly paired WhatsApp session answered a system event carrying no words with
 * EMPTY_TEXT_NOTICE, and that line reached a stranger's chat. The notice still has a job in a
 * conversation that already exists (a patient who sends only spaces), but in a chat with no
 * prior turn there is nothing to answer and nothing to say.
 */
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import request from "supertest";
import { createApp } from "../src/server.js";
import { resetDbInstance } from "../src/db.js";
import { bootstrapClinic } from "../src/db/clinic.js";
import { upsertConversationState } from "../src/db/conversationState.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-empty-body-"));
const token = "empty-body-test-token-0123456789ab";
process.env.INTERNAL_API_TOKEN = token;
process.env.DB_PATH = path.join(work, "empty.db");
const app = createApp();

const event = (phone: string, msgText: string) =>
  request(app)
    .post("/internal/event")
    .set("x-internal-token", token)
    .send({
      type: "message.created",
      payload: {
        clinic_id: 1,
        phone,
        msgText,
        isMedia: false,
        kind: "text",
        ts: new Date().toISOString(),
      },
    });

before(() => {
  bootstrapClinic();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("an empty body from a chat with no prior turn draws no reply at all", async () => {
  const res = await event("201099990001@c.us", "");
  assert.equal(res.status, 200);
  assert.equal(String(res.body.reply ?? ""), "", "silence, not the empty-message notice");
});

test("a zero-width-only body from a fresh chat draws no reply", async () => {
  const res = await event("201099990002@c.us", "\u200b\u200f\u2060\ufeff   ");
  assert.equal(res.status, 200);
  assert.equal(String(res.body.reply ?? ""), "");
});

test("an empty body inside an existing conversation still gets the notice", async () => {
  const phone = "201099990003@c.us";
  upsertConversationState(phone, { state: "welcome", context: {} }, 1);
  const res = await event(phone, "   ");
  assert.equal(res.status, 200);
  assert.match(String(res.body.reply ?? ""), /رسالة فاضية/, "a known chat still hears what arrived");
});
