/**
 * Independent takeover-contract measurement (verifier, 2026-12-11, round 8).
 *
 * Written from scratch, not by the author. The claim under test is the round-8 fix: the "we
 * already sent the holding line" marker lives in its own column, is written and read in whatever
 * id form the patient's row and message use, survives a hand-back, and is cleared by a stale
 * reset. Every case drives the real engine HTTP surface with a scripted model.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-takeover-"));
process.env.DB_PATH = path.join(work, "takeover.db");
process.env.INTERNAL_API_TOKEN = "takeover-token-0123456789abcdef";
process.env.LLM_API_KEY = "stub-key";
process.env.NODE_ENV = "test";

const HOLDING_AR = "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.";
let llmServer: Server, gwServer: Server;
let app: any;

function serve(handler: (req: any, res: any, raw: string) => void): Promise<Server> {
  const s = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => handler(req, res, raw));
  });
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r(s)));
}

before(async () => {
  llmServer = await serve((_req, res) => {
    const content = JSON.stringify({
      intent: "query", confidence: 0.9, action: "reply", patient_name: null, doctor_name: null,
      reply: "تحب تحجز إمتى؟", slot: null, reason: null,
    });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  gwServer = await serve((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end('{"ok":true,"sent":"text"}');
  });
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}`;
  process.env.GATEWAY_URL = `http://127.0.0.1:${(gwServer.address() as AddressInfo).port}`;
  const { createApp } = await import("../src/server.js");
  const { upsertClinic } = await import("../src/db/clinic.js");
  upsertClinic({
    name: "عيادة النيل", address: "شارع النيل",
    working_hours: { sun: [["09:00", "18:00"]], mon: [["09:00", "18:00"]], tue: [["09:00", "18:00"]],
      wed: [["09:00", "18:00"]], thu: [["09:00", "18:00"]], sat: [["09:00", "18:00"]], fri: [] },
    slot_minutes: 20, tz: "Africa/Cairo",
    price_list: [{ service: "كشف", price: 200, currency: "EGP" }],
  } as any);
  app = createApp();
});

after(() => {
  try { llmServer?.close(); gwServer?.close(); } catch {}
  rmSync(work, { recursive: true, force: true });
});

const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const say = async (phone: string, text: string): Promise<string> => {
  const res = await request(app).post("/internal/event").set("x-internal-token", "takeover-token-0123456789abcdef")
    .send({ type: "message.created", payload: { clinic_id: 1, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  await settle();
  assert.equal(res.status, 200);
  return typeof res.body?.reply === "string" ? res.body.reply : "";
};
const db = async () => (await import("../src/db.js")).getDbInstance();
const clinicId = async () => (await import("../src/db/clinic.js")).ensureClinicId();

/** Seed a parked conversation in the id form the dashboard (bare) or WhatsApp (JID) would use. */
async function seedRow(id: string, opts: { context?: Record<string, unknown> } = {}) {
  const d = await db();
  const cid = await clinicId();
  const now = new Date().toISOString();
  d.prepare(
    `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
     VALUES (?,?,?,?,?,?,1)
     ON CONFLICT(clinic_id, customer_id) DO UPDATE SET human_takeover = 1, state = 'escalate'`,
  ).run(id, cid, "escalate", JSON.stringify(opts.context ?? { history: [] }), now, now);
}

const forms = (digits: string) => ({ bare: digits, jid: `${digits}@c.us` });
const takeoverOn = async (id: string, on: boolean) => {
  const { setHumanTakeover } = await import("../src/db/conversationState.js");
  const cid = await clinicId();
  setHumanTakeover(id, on, cid);
};

// ── the four id-form combinations ────────────────────────────────────────────
for (const seedForm of ["bare", "jid"] as const) {
  for (const msgForm of ["bare", "jid"] as const) {
    test(`takeover: row ${seedForm}, message ${msgForm} — one holding line, then silence, hand-back keeps it`, async () => {
      const digits = `2011000${seedForm === "bare" ? "1" : "2"}${msgForm === "bare" ? "1" : "2"}`;
      const rowId = forms(digits)[seedForm];
      const msgId = forms(digits)[msgForm];
      await seedRow(rowId);
      assert.equal(await say(msgId, "عايز أكلم حد"), HOLDING_AR, "first takeover message must get the holding line");
      assert.equal(await say(msgId, "فيه حد؟"), "", "second takeover message must stay silent");
      assert.equal(await say(msgId, "؟؟"), "", "third takeover message must stay silent");
      // A hand-back from the dashboard does not clear the marker: a re-escalate stays silent.
      await takeoverOn(msgId, false);
      await takeoverOn(msgId, true);
      assert.equal(await say(msgId, "استنى، عايز أكلم حد تاني"), "", "re-escalate must not greet the patient twice");
      assert.equal(await say(msgId, "خلاص؟"), "", "and it stays silent afterwards");
    });
  }
}

// ── the stale reset ─────────────────────────────────────────────────────────
test("takeover: a stale inactivity reset clears the marker, so the next takeover greets once more", async () => {
  const digits = "2011000301";
  const id = `${digits}@c.us`;
  await seedRow(id);
  assert.equal(await say(id, "عايز أكلم حد"), HOLDING_AR);
  assert.equal(await say(id, "فيه حد؟"), "");
  // The chat has been parked with staff and the patient comes back after the idle window.
  const old = new Date(Date.now() - 3 * 3600_000).toISOString();
  (await db()).prepare("UPDATE conversation_state SET last_interaction_at = ?").run(old);
  await say(id, "السلام عليكم");            // this turn auto-resumes the chat back to the bot
  await say(id, "عايز أحجز");
  await takeoverOn(id, true);                // staff take it again
  assert.equal(await say(id, "عايز أكلم حد"), HOLDING_AR, "a new conversation after a stale reset must greet once");
  assert.equal(await say(id, "؟؟"), "", "and only once");
});

// ── the marker across id forms ──────────────────────────────────────────────
test("takeover: a legacy marker in context is honoured when the row is keyed in the other form", async () => {
  const digits = "2011000401";
  await seedRow(digits, { context: { takeover_holding_sent: true, history: [] } }); // row keyed bare
  assert.equal(await say(`${digits}@c.us`, "فيه حد؟"), "", "an upgraded volume must not greet the patient twice");
  const d = await db();
  const row = d.prepare("SELECT context, takeover_holding_at FROM conversation_state WHERE customer_id = ?").get(digits) as any;
  assert.ok(row?.takeover_holding_at, "the legacy marker should be migrated onto the column, not lost");
});
