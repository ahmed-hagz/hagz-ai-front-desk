/**
 * A clock that is accepted and then not passed down (2026-12-10).
 *
 * Three defects in one day had the same shape: a function takes `now` or `nowMs`, uses it for some
 * of its arithmetic, and then calls a slot or availability helper without it, so half the answer
 * comes from the real wall clock. The visible symptom was a test that passed at 07:54 and failed at
 * 12:29 on the same code, and a patient-facing day answer computed from two different clocks.
 *
 * This is a source scan, not a behavioural test: it fails the suite when a function that accepts a
 * clock calls a time-sensitive helper without handing that clock over.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "src");

/** Helpers whose answer depends on the clock. Each accepts `{ now }` as an option. */
const CLOCK_SENSITIVE = [
  "listAvailableSlots",
  "listMultiDayAvailableSlots",
  "revalidateSlot",
  "listDaySlots",
  "detectTimeInquiry",
  "carriedRequestDay",
];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** Every top-level function whose signature names a clock, with its body. */
function functionsWithClock(src: string): Array<{ name: string; body: string }> {
  const found: Array<{ name: string; body: string }> = [];
  const re = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = src.indexOf("(", m.index);
    let depth = 0;
    let i = open;
    for (; i < src.length; i += 1) {
      if (src[i] === "(") depth += 1;
      else if (src[i] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const params = src.slice(open + 1, i);
    if (!/\bnow(Ms)?\b/.test(params)) continue;
    const braceOpen = src.indexOf("{", i);
    if (braceOpen === -1) continue;
    let bd = 0;
    let j = braceOpen;
    for (; j < src.length; j += 1) {
      if (src[j] === "{") bd += 1;
      else if (src[j] === "}") {
        bd -= 1;
        if (bd === 0) break;
      }
    }
    found.push({ name: m[1], body: src.slice(braceOpen, j + 1) });
  }
  return found;
}

/** Argument list of every call to `name` in `body`. */
function calls(body: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\b${name}\\s*\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = i + 1;
    for (; i < body.length; i += 1) {
      if (body[i] === "(") depth += 1;
      else if (body[i] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push(body.slice(start, i));
  }
  return out;
}

test("a function that accepts a clock hands it to every time-sensitive helper it calls", () => {
  const offenders: string[] = [];
  for (const file of sources(ROOT)) {
    const src = readFileSync(file, "utf8");
    for (const fn of functionsWithClock(src)) {
      for (const helper of CLOCK_SENSITIVE) {
        for (const args of calls(fn.body, helper)) {
          if (!/\bnow(Ms)?\b/.test(args)) {
            offenders.push(`${path.relative(ROOT, file)}: ${fn.name} calls ${helper}(${args.trim().slice(0, 60)}) without its clock`);
          }
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `clock accepted and not passed down:\n${offenders.join("\n")}`);
});
