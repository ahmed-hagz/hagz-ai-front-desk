/**
 * Two services named in one question (2026-12-18, parent).
 *
 * The verifier's finding: «بتعملوا تنظيف وتبييض؟» was answered with one service's price, as if that
 * were the total. The clinic recorded two separate prices; it recorded no sum. So the reply names
 * every service the patient asked about, each with its own recorded price, and never adds them up.
 * A service with no recorded price is named and marked as unrecorded rather than left out or
 * guessed. Each case runs in its own process with its own database.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-two-"));
process.env.DB_PATH = path.join(work, "two.db");

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { serviceFromClinic } from "../src/serviceAnswers.js";
import { setEngineNow } from "@ai-front-desk/contracts";

let clinic: Clinic;
let unpriced: Clinic;

before(() => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  getDbInstance();
  const hours: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) hours[day] = [["09:00", "21:00"]];
  clinic = createClinic({
    name: "عيادة السعرين",
    address: "x",
    phone: "1",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "تنظيف" }, { name: "تبييض" }],
    price_list: [
      { service: "تنظيف", price: 300, currency: "EGP" },
      { service: "تبييض", price: 500, currency: "EGP" },
    ],
  } as never) as Clinic;
  unpriced = createClinic({
    name: "عيادة بلا سعر",
    address: "y",
    phone: "2",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "تنظيف" }, { name: "تبييض" }],
    price_list: [{ service: "تنظيف", price: 300, currency: "EGP" }],
  } as never) as Clinic;
});

test("two services named get two prices, never one price and never a sum", () => {
  const answer = serviceFromClinic("بتعملوا تنظيف وتبييض؟", clinic, "ar");
  assert.equal(answer.known, true);
  assert.match(answer.answer, /تنظيف/);
  assert.match(answer.answer, /تبييض/);
  assert.match(answer.answer, /300/);
  assert.match(answer.answer, /500/);
  // No invented total: 800 appears nowhere.
  assert.equal(answer.answer.includes("800"), false, answer.answer);
});

test("the same in English", () => {
  const answer = serviceFromClinic("Do you offer cleaning and whitening?", clinic, "en");
  assert.equal(answer.known, true);
  // The clinic writes its services in Arabic, so the English reply names them as the record does.
  assert.match(answer.answer, /تنظيف/);
  assert.match(answer.answer, /تبييض/);
  assert.match(answer.answer, /300/);
  assert.match(answer.answer, /500/);
  assert.equal(answer.answer.includes("800"), false, answer.answer);
});

test("a service with no recorded price is named as unrecorded, not dropped and not guessed", () => {
  const answer = serviceFromClinic("بتعملوا تنظيف وتبييض؟", unpriced, "ar");
  assert.equal(answer.known, true);
  assert.match(answer.answer, /تنظيف/);
  assert.match(answer.answer, /تبييض/);
  assert.match(answer.answer, /مش مسجل/);
  assert.equal(answer.answer.includes("800"), false, answer.answer);
});

test("one service named is still answered exactly as before", () => {
  const answer = serviceFromClinic("بتعملوا تنظيف؟", clinic, "ar");
  assert.equal(answer.known, true);
  assert.match(answer.answer, /تنظيف/);
  assert.match(answer.answer, /300/);
  assert.equal(answer.answer.includes("تبييض"), false, answer.answer);
});
