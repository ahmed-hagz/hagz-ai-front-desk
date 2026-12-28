/**
 * 2026-12-25, parent: a Gemini 503 reached a patient as the glitch line twice in eight calls. One retry
 * happens inside the turn, and if the provider keeps refusing the line the patient gets is one a clinic
 * would be willing to have said on its behalf - never a system error, and it still offers a booking.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-5xx-"));
process.env.DB_PATH = path.join(work, "d.db");
process.env.LLM_API_KEY = "test-key";
process.env.LLM_PROVIDER = "custom";
process.env.LLM_MODEL = "test-model";
process.env.LLM_RETRY_MAX_MS = "100";

import { getFallbackReply } from "../src/llm.js";
import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import { runModelFirstTurn } from "../src/modelTurn.js";

let llm: Server | undefined;
let calls = 0;
let failuresLeft = 0;

function startLlm(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      calls += 1;
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { message: "The model is overloaded." } }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "أهلاً بحضرتك، أقدر أساعدك في إيه؟" } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      resolve();
    });
  });
}

const hours: Record<string, string[][]> = {};
for (const d of ["sun", "mon", "tue", "wed", "thu", "sat"]) hours[d] = [["10:00", "14:00"]];

before(async () => {
  await startLlm();
  getDbInstance();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("one 503 is retried inside the turn and the patient never sees the error line", async () => {
  setEngineNow(new Date("2026-12-25T08:00:00Z"));
  const clinic = createClinic({ name: "عيادة الخمسماية", address: "شارع 5", phone: "1", working_hours: hours,
    slot_minutes: 20, tz: "Africa/Cairo", doctors: [{ name: "د. سامي", specialty: "باطنة" }] } as never);
  calls = 0;
  failuresLeft = 1;
  const turn = await runModelFirstTurn(clinic, "201001670001", "ممكن تساعدني؟", [], {});
  assert.equal(calls, 2, `the 503 was not retried once (calls: ${calls})`);
  assert.match(turn.reply, /أقدر أساعدك/, `the retry did not answer: ${turn.reply}`);
  assert.doesNotMatch(turn.reply, /حدث خطأ مؤقت|مشكلة عندي/, `the patient saw an error line: ${turn.reply}`);
});

test("when the provider keeps refusing, the line is one a clinic can stand behind", async () => {
  setEngineNow(new Date("2026-12-25T08:00:00Z"));
  const clinic = createClinic({ name: "عيادة الخمسماية ٢", address: "شارع 6", phone: "2", working_hours: hours,
    slot_minutes: 20, tz: "Africa/Cairo", doctors: [{ name: "د. سامي", specialty: "باطنة" }] } as never);
  calls = 0;
  failuresLeft = 99;
  const turn = await runModelFirstTurn(clinic, "201001670002", "ممكن تساعدني؟", [], {});
  assert.doesNotMatch(turn.reply, /حدث خطأ مؤقت|temporary error|system error/i, `a system error line: ${turn.reply}`);
  assert.match(turn.reply, /أحجزلك|ميعاد/, `the fallback does not offer a booking: ${turn.reply}`);
  assert.match(getFallbackReply("en"), /book you|appointment/i);
  assert.doesNotMatch(getFallbackReply("en"), /temporary|error/i);
});
