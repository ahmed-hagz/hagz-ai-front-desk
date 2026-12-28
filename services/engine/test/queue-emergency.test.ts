/**
 * 2026-12-25, parent: in queue mode a bleeding emergency opened walk-in ticket number 1 in the same
 * turn that sent the patient to A&E. An emergency never takes a queue number; an ordinary walk-in
 * request still does.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-qe-"));
process.env.DB_PATH = path.join(work, "qe.db");
const TOKEN = "qe-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.ENGINE_MODE = "model";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import { openQueue } from "../src/queue.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, day) => {
  acc[day] = [["00:00", "23:59"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let reply = "";

before(async () => {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      process.env.LLM_MODEL = "test-model";
      resolve();
    });
  });
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الطابور", address: "شارع 9", phone: "+201000009970", slug: "qe",
    working_hours: WORKING, slot_minutes: 20, tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  } as never);
  getDbInstance().prepare("UPDATE clinic SET queue_mode = 1 WHERE id = ?").run(clinic.id);
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

const say = async (phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

const rows = (phone: string) =>
  (getDbInstance().prepare("SELECT kind, phone FROM notification WHERE clinic_id = ?").all(clinic.id) as Array<{ kind: string; phone: string | null }>)
    .filter((row) => String(row.phone ?? "").replace(/\D/g, "").endsWith(phone.slice(-4)));

test("an emergency in queue mode writes the row and takes no ticket", async () => {
  reply = "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
  const out = await say("201001671001", "والدي بيتنزف ومحتاج دكتور حالاً");
  assert.match(out, /مستشفى|طوارئ/, out);
  assert.equal(openQueue(clinic).length, 0, `an emergency took a queue ticket: ${JSON.stringify(openQueue(clinic))}`);
  const kinds = rows("201001671001").map((row) => row.kind);
  assert.equal(kinds.filter((kind) => kind === "emergency").length, 1, JSON.stringify(kinds));
});

test("an ordinary walk-in still takes a ticket in queue mode", async () => {
  reply = "تمام، أقدر أسجلك في الطابور.";
  await say("201001671002", "عايز أجي العيادة النهاردة");
  const tickets = openQueue(clinic);
  assert.equal(tickets.length, 1, `an ordinary walk-in got no ticket: ${JSON.stringify(tickets)}`);
});
