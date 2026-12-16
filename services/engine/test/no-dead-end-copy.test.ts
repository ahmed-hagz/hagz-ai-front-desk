/**
 * The class, not the instance (2026-12-09).
 *
 * "Call the clinic" has turned up four times: a price question, an unpriced service, a repeated
 * complaint, and the model-failure fallback. Each time it was fixed where it was found. This scans
 * the engine's patient-facing copy for the phrase family so the next one is caught by search rather
 * than by a patient noticing.
 *
 * The bot IS the clinic's WhatsApp number, so a reply that tells the patient to call or contact the
 * clinic leaves them with nowhere to go. Owner-facing portal screens (authPages, dashboard) are not
 * patient copy and are not scanned.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const SKIP = new Set(["authPages.ts", "dashboard.ts", "unpricedService.ts"]); // owner-facing UI + the detector itself

const DEAD_END =
  /(?:كل[مّ]\s*العيادة|اتصل\s*بالعيادة|اتصلوا\s*بالعيادة|رقم\s*العيادة|ياريت\s*تكلم\s*العيادة|call (?:the )?clinic|contact (?:the )?clinic|phone (?:the )?clinic|clinic phone number|give the clinic number)/i;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return full.endsWith(".ts") && !SKIP.has(name) ? [full] : [];
  });
}

test("no patient-facing copy tells the patient to call the clinic", () => {
  const offenders: string[] = [];
  for (const file of files(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      // The guard's own matcher legitimately contains the phrase family.
      if (line.includes("DEAD_END") || line.includes("refersToClinicPhone")) return;
      if (DEAD_END.test(line)) offenders.push(`${path.relative(SRC, file)}:${i + 1}: ${trimmed.slice(0, 120)}`);
    });
  }
  assert.deepEqual(offenders, [], `dead-end copy found:\n${offenders.join("\n")}`);
});
