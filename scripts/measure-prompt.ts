import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-measure-"));
process.env.DB_PATH = path.join(work, "m.db");

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WINDOW = [["09:00", "18:00"]];

const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const llm = await import("../services/engine/src/llm.js");

const clinic = upsertClinic({
  name: "عيادة تجريبية",
  address: "شارع تجريبي 1",
  working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = WINDOW), acc), {}),
  slot_minutes: 20,
  tz: "Africa/Cairo",
});

// 27 slots/day for 3 days, the shape the engine sends when the patient asks about "tomorrow"
const slots: Array<{ start_at: string; end_at: string }> = [];
for (let day = 0; day < 3; day++) {
  for (let i = 0; i < 27; i++) {
    const h = 9 + Math.floor((i * 20) / 60);
    const m = (i * 20) % 60;
    const iso = `2026-11-${28 + day}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`;
    slots.push({ start_at: iso, end_at: iso });
  }
}

const full = llm.buildSystemPrompt(clinic, slots, undefined, "ar");
const noSlots = llm.buildSystemPrompt(clinic, [], undefined, "ar");
const noClinic = llm.buildSystemPrompt(null, slots, undefined, "ar");

const chars = (s: string) => s.length;
console.log("system prompt chars:", chars(full));
console.log("  without slots  :", chars(noSlots), " => slots block:", chars(full) - chars(noSlots));
console.log("  base (no clinic):", chars(noClinic));
const body = llm.buildRequestBody([{ role: "user", content: "السلام عليكم" }], clinic, slots, undefined, "ar");
console.log("total request chars:", JSON.stringify(body).length);
console.log("slots sent:", slots.length);

rmSync(work, { recursive: true, force: true });
process.exit(0);
