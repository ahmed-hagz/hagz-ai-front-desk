/**
 * Round 15 — a restart in the middle of a confirmation (2026-12-11).
 *
 * The persisted conversation was written but never read back: the engine built a fresh
 * Conversation on every boot, so a restart mid-flow lost the name, the doctor and the offered
 * slot, and the patient's "أيوه" was answered as if the conversation had never happened.
 *
 * This kills the process rather than starting a second app in-process, because a second app in
 * the same process still shares the module-level session map, and that map is what hid the bug.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { upsertCustomer } from "../src/db/customer.js";
import { listAppointments } from "../src/db/appointment.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineDir = path.resolve(here, "..");
const work = mkdtempSync(path.join(tmpdir(), "afd-r15-restart-"));
const DB_PATH = path.join(work, "restart.db");
const TOKEN = "r15-restart-token-0123456789ab";
const PORT = 4471;
const DAY = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

let llm: Server | undefined;
let child: ChildProcess | undefined;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["10:00", "18:00"]];
  return acc;
}, {});

function startLlmStub(): Promise<number> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.95,
        action: "book-something",
        patient_name: "سارة علي",
        slot: { start_at: `${DAY}T10:00:00`, end_at: `${DAY}T10:20:00` },
        reply: "تمام، 10:00.",
        reason: null,
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => resolve((llm!.address() as { port: number }).port));
  });
}

async function boot(llmPort: number): Promise<ChildProcess> {
  const proc = spawn(process.execPath, ["--import", "tsx/esm", "src/main.ts"], {
    cwd: engineDir,
    env: {
      ...process.env,
      DB_PATH,
      ENGINE_PORT: String(PORT),
      ENGINE_HOST: "127.0.0.1",
      INTERNAL_API_TOKEN: TOKEN,
      PORTAL_SESSION_SECRET: "r15-restart-secret-0123456789abcdef01234567",
      LLM_API_KEY: "test-key",
      LLM_BASE_URL: `http://127.0.0.1:${llmPort}`,
      LLM_RETRY_MAX_MS: "100",
      CLINIC_TZ: "Africa/Cairo",
    },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return proc;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill("SIGKILL");
  throw new Error("the engine did not come up");
}

const say = async (clinicId: number, phone: string, text: string) => {
  const res = await fetch(`http://127.0.0.1:${PORT}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": TOKEN },
    body: JSON.stringify({
      type: "message.created",
      payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    }),
  });
  assert.equal(res.status, 200, "the turn is served");
  return String(((await res.json()) as { reply?: string }).reply ?? "");
};

let clinicId = 0;

before(async () => {
  process.env.DB_PATH = DB_PATH;
  getDbInstance();
  const clinic = createClinic({
    name: "عيادة إعادة التشغيل",
    address: "شارع ٥",
    phone: "+201000000801",
    slug: "r15-restart",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. الاختبار", specialty: "أسنان" }],
  });
  clinicId = clinic.id;
});

after(() => {
  child?.kill("SIGKILL");
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a conversation killed mid-confirmation is resumed, not restarted", async () => {
  const llmPort = await startLlmStub();
  const phone = "+201000000811";

  upsertCustomer({ phone, name: "سارة علي" }, clinicId);
  child = await boot(llmPort);
  await say(clinicId, phone, `عايز أحجز ${DAY}`);
  const offered = await say(clinicId, phone, DAY);
  assert.match(offered, /10:00/, `the bot offers 10:00: ${offered}`);
  assert.match(offered, /أحجزلك.*؟|confirm/i, "and asks the patient to confirm");

  // The crash: no graceful shutdown, no second app in this process.
  const first = child;
  child = undefined;
  first.kill("SIGKILL");
  await new Promise<void>((resolve) => first.once("exit", () => resolve()));

  child = await boot(llmPort);
  const booked = await say(clinicId, phone, "أيوه");
  const mine = listAppointments({ clinicId }).filter((a) => a.phone.includes("811"));
  assert.equal(mine.length, 1, `the appointment is booked after the restart: ${booked}`);
  assert.equal(mine[0].start_at, `${DAY}T10:00:00`, "at the slot that was offered before the crash");
});
