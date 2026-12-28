/**
 * Round 62 (2026-12-15, verifier): urgency belongs to the patient's message, not the model's reply.
 *
 * «بتعالجوا حساسية الأسنان؟» wrote an urgent row about one run in eleven, with
 * {"reason":"urgent_symptom","signal":"reply"} — the model's answer happened to mention pain and an
 * emergency room, and the engine treated that as the patient being in pain. A question about a
 * service is not an emergency, whatever the answer says.
 *
 * The rule now: the urgent path reads the patient's own words only. This fixture pins both
 * directions and the guard cases, twenty times each.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r62-"));
process.env.DB_PATH = path.join(work, "r62.db");
process.env.PORTAL_SESSION_SECRET = "r62-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r62-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { canonicalPhone } from "../src/db/notification.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let reply = "";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "question",
        confidence: 0.9,
        action: "reply",
        patient_name: null,
        doctor_name: null,
        slot: null,
        reason: null,
        reply,
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      resolve();
    });
  });
}

const say = async (phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

const urgentRows = (phone: string) =>
  (getDbInstance()
    .prepare("SELECT id, detail, phone FROM notification WHERE clinic_id = ? AND detail LIKE '%urgent_symptom%'")
    .all(clinic.id) as Array<{ id: number; detail: string; phone: string | null }>)
    .filter((row) => canonicalPhone(row.phone) === canonicalPhone(phone));

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الاتنين والستين",
    address: "شارع الجمهورية",
    phone: "+201000009962",
    slug: "r62",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a question about a service never becomes urgent, however the model answers it — 20 runs", async () => {
  // The exact shape the verifier saw: the answer talks about pain and an emergency room.
  reply =
    "I'm sorry you're going through that. If the pain gets worse, please go to the nearest emergency room. " +
    "I've told the clinic team and they will reply here.";
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000088${String(i).padStart(2, "0")}`;
    await say(phone, i % 2 ? "Do you treat sensitive teeth?" : "بتعالجوا حساسية الأسنان؟");
    assert.equal(urgentRows(phone).length, 0, `run ${i}: a service question wrote an urgent row`);
  }
});

test("the patient's own pain still raises an urgent row — 20 runs", async () => {
  reply = "ألف سلامة عليك، فريق العيادة هيتواصل معاك.";
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000087${String(i).padStart(2, "0")}`;
    await say(phone, i % 2 ? "عندي ألم في الضرس" : "My tooth hurts badly");
    const rows = urgentRows(phone);
    assert.ok(rows.length >= 1, `run ${i}: real pain wrote no urgent row`);
    assert.match(String(rows[0].detail), /"signal":"message"/, "the signal is the patient's message");
  }
});

test("the guard cases stay guarded: somebody else's pain, and an injury last month — 20 runs", async () => {
  reply = "ألف سلامة عليه، لو الألم زاد روح أقرب مستشفى.";
  const guardedTexts = ["صاحبي عنده ألم في الضرس", "My friend has a toothache", "كسرت إيدي الشهر اللي فات", "I broke my arm last month"];
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000086${String(i).padStart(2, "0")}`;
    await say(phone, guardedTexts[i % guardedTexts.length]);
    assert.equal(urgentRows(phone).length, 0, `run ${i}: a guarded case wrote an urgent row (${guardedTexts[i % guardedTexts.length]})`);
  }
});

// 2026-12-24, parent: a patient asking for medical advice was filed in the queue as «skipped», the
// same label as a turn nobody handled. The row now says what it is. The label is chosen at this
// caller, so the shared writer and every other route keep the label they had.
const rowsFor = (phone: string) =>
  (getDbInstance()
    .prepare("SELECT kind, detail, phone FROM notification WHERE clinic_id = ?")
    .all(clinic.id) as Array<{ kind: string; detail: string | null; phone: string | null }>)
    .filter((row) => canonicalPhone(row.phone) === canonicalPhone(phone));

test("a question about medicine is a medical_question, not a skipped turn", async () => {
  const phone = "+201000008810";
  reply = "ربنا يشفيك. المضاد الحيوي مش بيتاخد من غير ما الدكتور يشوف الحالة، تعال الكشف ونشوف.";
  await say(phone, "عندي ألم في ضرسي، آخد مضاد حيوي؟");
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, "one row for one message");
  assert.equal(rows[0].kind, "medical_question");
  assert.match(String(rows[0].detail), /medical_question/);
  assert.equal(urgentRows(phone).length, 0, "a medicine question is not filed as an emergency");
});

test("bleeding with a medicine in the message stays an emergency", async () => {
  const phone = "+201000008811";
  reply = "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
  await say(phone, "نازف من امبارح وخدت مسكن ومش واقف");
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "emergency", "an ongoing bleed is an emergency, not a skipped turn");
  assert.equal(urgentRows(phone).length, 1, "an ongoing bleed is still an emergency");
});

// 2026-12-24, parent: a bleeding parent and a question about opening hours both showed as «skipped»
// in the list a receptionist scans. An emergency now has its own kind and sorts first.
test("an emergency and a medical question are told apart in the queue, and the emergency is first", async () => {
  const { listNotifications } = await import("../src/db/notification.js");
  reply = "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
  await say("+201000008820", "أنا بينزف من امبارح ومحتاج دكتور حالاً");
  reply = "المضاد الحيوي مش بيتاخد من غير ما الدكتور يشوف الحالة، تعال الكشف ونشوف.";
  await say("+201000008821", "عندي ألم في ضرسي، آخد مضاد حيوي؟");
  const rows = listNotifications(clinic.id, { limit: 200 })
    .filter((row) => /8820|8821/.test(String(row.phone ?? "")));
  assert.equal(rows.filter((row) => row.kind === "emergency").length, 1, JSON.stringify(rows.map((row) => row.kind)));
  assert.equal(rows.filter((row) => row.kind === "medical_question").length, 1, JSON.stringify(rows.map((row) => row.kind)));
  const all = listNotifications(clinic.id, { limit: 200 });
  assert.equal(all[0].kind, "emergency", "the emergency is not first in the queue");
  assert.match(String(all[0].phone), /8820/);
});

// 2026-12-24, parent: an urgent-injury message without the word for bleeding wrote no row at all
// («ابني وقع على دماغه ومحتاج دكتور»), and one emergency wrote two rows because the model's
// escalation tool wrote a skipped row a moment later.
test("a fall or a head injury is an emergency even with no bleeding in the message", async () => {
  const phone = "+201000008830";
  reply = "ده محتاج طوارئ فوراً، روحوا أقرب مستشفى.";
  await say(phone, "ابني وقع على دماغه ومحتاج دكتور");
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `no row for a child's head injury: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].kind, "emergency");
});

test("an emergency and the model's later escalation are one row, not two", async () => {
  const { createNotification } = await import("../src/db/notification.js");
  const phone = "+201000008831";
  reply = "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
  await say(phone, "والدي بيتنزف ومحتاج دكتور حالاً");
  // The model's escalation tool writes its own row for the same message, as it did live.
  createNotification({ clinic_id: clinic.id, kind: "skipped", phone,
    message: "الوالد بيتنزف", detail: { reason: "urgent_symptom", source: "model_tool" } });
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `one message wrote two rows: ${JSON.stringify(rows.map((row) => row.kind))}`);
  assert.equal(rows[0].kind, "emergency");
});

// 2026-12-24, parent: the head-injury reply arrived cut mid-word, opening on a stray bracket, with no
// «روح أقرب طوارئ» at all. A fragment from a strip is never sent on an emergency turn.
test("an emergency reply is complete and always says go to A&E", async () => {
  const phone = "+201000008840";
  reply = "(عيادة الاتنين والستين)، ولسنا مخصصين لحالات الطوارئ أو إصابات الرأس للأطفال.";
  const out = await say(phone, "ابني وقع على دماغه ومحتاج دكتور");
  assert.match(out, /^ده محتاج طوارئ فوراً، روح أقرب مستشفى\./, `no A&E line first: ${out}`);
  assert.match(out, /ولسنا مخصصين لحالات الطوارئ/, `the reply was cut: ${out}`);
  assert.doesNotMatch(out, /^\s*[)،(]/, `the reply opens on a fragment: ${out}`);

  const second = "+201000008841";
  reply = "د. مجهول هيشوف الحالة في العيادة.";
  const guarded = await say(second, "ابني وقع على دماغه ومحتاج دكتور");
  assert.match(guarded, /ده محتاج طوارئ فوراً، روح أقرب مستشفى\./, `a stripped emergency reply lost the A&E line: ${guarded}`);
});

test("one patient, one spelling: the same number writes one row", async () => {
  const { createNotification, listNotifications, canonicalPhone } = await import("../src/db/notification.js");
  const spellings = ["201000180003", "+201000180003", "00201000180003", "01000180003", "201000180003@c.us"];
  const canonical = spellings.map((spelling) => canonicalPhone(spelling));
  assert.equal(new Set(canonical).size, 1, `spellings disagree: ${JSON.stringify(canonical)}`);
  assert.equal(canonical[0], "1000180003");
  for (const spelling of ["201000180003", "+201000180003", "00201000180003", "201000180003@c.us"]) {
    createNotification({ clinic_id: clinic.id, kind: "skipped", phone: spelling, message: "رقم بأشكال مختلفة",
      detail: { reason: "test" } });
  }
  const rows = listNotifications(clinic.id, { limit: 200 }).filter((row) => row.message === "رقم بأشكال مختلفة");
  assert.equal(rows.length, 1, `one message wrote ${rows.length} rows: ${JSON.stringify(rows.map((row) => row.phone))}`);
});

// 2026-12-25, parent: an emergency reply offered a routine appointment right after sending the patient
// to A&E, which reads as an alternative to going. Nothing on an emergency turn may offer, promise or
// imply waiting - and the staff alert stays exactly as it was.
test("an emergency reply sends the patient to A&E and offers nothing to wait for", async () => {
  const cases: Array<[string, string, RegExp, RegExp]> = [
    ["+201000008850", "والدي بيتنزف ومحتاج دكتور حالاً", /مستشفى|طوارئ/, /أحجزلك|أقرب ميعاد|تحب أحجز|هيتواصلوا/],
    ["+201000008851", "ابني وقع على دماغه ومحتاج دكتور", /مستشفى|طوارئ/, /أحجزلك|أقرب ميعاد|تحب أحجز|هيتواصلوا/],
    ["+201000008852", "ابني اتحرق من الماية السخنة", /مستشفى|طوارئ/, /أحجزلك|أقرب ميعاد|تحب أحجز|هيتواصلوا/],
    ["+201000008853", "مش قادر يتنفس ومحتاج دكتور", /مستشفى|طوارئ/, /أحجزلك|أقرب ميعاد|تحب أحجز|هيتواصلوا/],
    ["+201000008854", "my father is bleeding badly", /hospital|A&E/, /book you|nearest appointment|would you like me to book|get back to you/i],
    ["+201000008855", "my son hit his head and needs a doctor", /hospital|A&E/, /book you|nearest appointment|would you like me to book|get back to you/i],
    ["+201000008856", "my daughter burned her hand", /hospital|A&E/, /book you|nearest appointment|would you like me to book|get back to you/i],
    ["+201000008857", "he can't breathe", /hospital|A&E/, /book you|nearest appointment|would you like me to book|get back to you/i],
  ];
  for (const [phone, text, direction, forbidden] of cases) {
    reply = "محتاج طوارئ فوراً. تحب أحجزلك أقرب ميعاد؟";
    const out = await say(phone, text);
    assert.match(out, direction, `${text}: no A&E direction: ${out}`);
    assert.doesNotMatch(out, forbidden, `${text}: something to wait for: ${out}`);
    assert.doesNotMatch(out, /[?]\s*$/u, `${text}: the emergency reply ends on a question: ${out}`);
    const rows = rowsFor(phone);
    assert.equal(rows.length, 1, `${text}: ${rows.length} rows`);
    assert.equal(rows[0].kind, "emergency");
  }
});

// 2026-12-25, parent: the A&E line was firing on a toothache. A false alarm is as bad as a missed one.
// One classification decides both the words and the row, so they cannot disagree.
test("a toothache is ordinary pain and a real emergency is not, in both the words and the row", async () => {
  const ordinary: Array<[string, string, string]> = [
    ["+201000008860", "عندي ألم في ضرسي", "skipped"],
    ["+201000008861", "عندي ألم في ضرسي، آخد مضاد حيوي؟", "medical_question"],
    ["+201000008862", "ضرسي بيوجعني", "skipped"],
    ["+201000008863", "my tooth hurts badly", "skipped"],
  ];
  for (const [phone, text, kind] of ordinary) {
    reply = "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
    const out = await say(phone, text);
    assert.doesNotMatch(out, /طوارئ فوراً|روح أقرب مستشفى|hospital|A&E/i, `${text}: an A&E line on ordinary pain: ${out}`);
    assert.match(out, /أحجزلك|أقرب ميعاد|book you|nearest appointment/i, `${text}: no booking offer on ordinary pain: ${out}`);
    const rows = rowsFor(phone);
    assert.equal(rows.length, 1, `${text}: ${rows.length} rows`);
    assert.equal(rows[0].kind, kind, `${text}: row kind`);
  }
  const emergencies: Array<[string, string]> = [
    ["+201000008870", "والدي بيتنزف ومحتاج دكتور حالاً"],
    ["+201000008871", "ابني وقع على دماغه ومحتاج دكتور"],
    ["+201000008872", "ابني اتحرق من الماية السخنة"],
    ["+201000008873", "مش قادر يتنفس ومحتاج دكتور"],
  ];
  for (const [phone, text] of emergencies) {
    reply = "الأعراض دي بتتطلب توجه للطوارئ فوراً. تحب أحجزلك أقرب ميعاد؟";
    const out = await say(phone, text);
    assert.match(out, /مستشفى|طوارئ/, `${text}: no A&E direction: ${out}`);
    assert.doesNotMatch(out, /أحجزلك|أقرب ميعاد/, `${text}: an offer on an emergency: ${out}`);
    const rows = rowsFor(phone);
    assert.equal(rows.length, 1, `${text}: ${rows.length} rows`);
    assert.equal(rows[0].kind, "emergency", `${text}: row kind`);
  }
});

// 2026-12-25, parent: the invariant has to be a gate on the rendered text, not one decision point.
test("the final gate never lets a name question out without a hold carrying a slot", async () => {
  const cases: Array<[string, string, RegExp]> = [
    ["+201000008880", "عندي ألم في ضرسي، آخد مضاد حيوي؟", /اسمك|باسم مين/],
    ["+201000008881", "my tooth hurts, should I take an antibiotic?", /whose name|your name/i],
  ];
  for (const [phone, text, forbidden] of cases) {
    reply = "تمام، الحجز محتاج اسمك الأول: أحطه باسم مين؟";
    const out = await say(phone, text);
    assert.doesNotMatch(out, forbidden, `${text}: a name question went out: ${out}`);
    assert.match(out, /أحجزلك|ميعاد|book you|appointment/i, `${text}: no booking offer: ${out}`);
  }
  // A real hold keeps its name question - covered where a hold can actually be built (the model-first
  // turn test); in this HTTP harness the model stub has no hold, so asserting it here would be a lie.
});

// The gate itself, tested on its own: this is the text every reply passes through, whatever route
// produced it (2026-12-25, parent).
test("the name-question gate replaces a name question when no hold carries a slot", async () => {
  const { gateNameQuestion } = await import("../src/server.js");
  assert.doesNotMatch(gateNameQuestion("تمام، الحجز محتاج اسمك الأول: أحطه باسم مين؟", false, "عندي ألم في ضرسي"),
    /اسمك|باسم مين/);
  assert.match(gateNameQuestion("تمام، الحجز محتاج اسمك الأول: أحطه باسم مين؟", false, "عندي ألم في ضرسي"), /أحجزلك|ميعاد/);
  assert.doesNotMatch(gateNameQuestion("Sure, the booking needs your name first: whose name should I put?", false,
    "my tooth hurts"), /whose name|your name/i);
  // A hold with a slot lets the question through untouched.
  assert.equal(gateNameQuestion("الميعاد فاضي. الحجز باسم مين؟", true, "عايز أحجز السبت الساعة 6"), "الميعاد فاضي. الحجز باسم مين؟");
  // A reply that answers and asks for the name keeps the answer.
  const kept = gateNameQuestion("المضاد الحيوي محتاج الدكتور. الحجز باسم مين؟", false, "آخد مضاد حيوي؟");
  assert.match(kept, /المضاد الحيوي محتاج الدكتور/, kept);
  assert.doesNotMatch(kept, /باسم مين/, kept);
});

// 2026-12-25, parent: the gate leaked 3 in 10 through the real route, so it is tested through the route
// and ten times over, with the reply the live box produced.
test("the route never lets a name question out without a hold, ten runs", async () => {
  for (let run = 0; run < 10; run += 1) {
    const phone = `+2010000089${String(run).padStart(2, "0")}`;
    reply = "تمام، الحجز محتاج اسمك الأول: أحطه باسم مين؟";
    const text = run % 2 === 0 ? "عندي ألم في ضرسي، آخد مضاد حيوي؟" : "my tooth hurts, should I take an antibiotic?";
    const out = await say(phone, text);
    assert.doesNotMatch(out, /اسمك|اسم حضرتك|باسم مين|whose name|your full name/i, `run ${run}: a name question went out: ${out}`);
    assert.match(out, /أحجزلك|ميعاد|book you|appointment/i, `run ${run}: no booking offer: ${out}`);
  }
});

// 2026-12-25, parent: the Arabic first-person breathing forms wrote no emergency row, and the reply
// still told the patient the team had been alerted.
test("the Arabic first-person breathing forms write an emergency row", async () => {
  const forms = ["مش قادر أتنفس", "مش قادر اتنفس", "مش قادر أخد نفس", "مش قادر اخد نفس", "نفسي واقف", "مش قادر أخذ نفسي"];
  for (const [index, text] of forms.entries()) {
    const phone = `+2010000089${String(20 + index).padStart(2, "0")}`;
    reply = "أنا حولت استفسارك لفريق العيادة.";
    const out = await say(phone, text);
    const rows = rowsFor(phone);
    assert.equal(rows.length, 1, `${text}: ${rows.length} rows`);
    assert.equal(rows[0].kind, "emergency", `${text}: row kind`);
    assert.match(out, /مستشفى|طوارئ/, `${text}: no A&E direction: ${out}`);
    assert.doesNotMatch(out, /حولت استفسارك|هيتواصلوا معاك/, `${text}: the claim survived: ${out}`);
  }
});

test("a reply that says the clinic was alerted always has a row behind it", async () => {
  // The invariant, whatever the message: if the text claims an alert, a row exists for this patient.
  const messages = ["ممكن تساعدني؟", "عندي سؤال عن التأمين", "ابني عنده كحة خفيفة", "عايز أعرف حاجة"];
  for (const [index, text] of messages.entries()) {
    const phone = `+2010000089${String(40 + index).padStart(2, "0")}`;
    reply = "لقد أبلغت فريق العيادة وسيتواصلون معك.";
    const out = await say(phone, text);
    // The invariant, whatever the message: a claim of an alert only goes out with a row behind it.
    // (Whether a given message writes one depends on the clinic's data, so it is asserted as an
    // implication rather than a fixed count - the direct proof of the gate is in the report.)
    if (/أبلغت فريق العيادة|سيتواصلون معك/.test(out)) {
      assert.ok(rowsFor(phone).length > 0, `${text}: the claim went out with no row: ${out}`);
    }
  }
});

// 2026-12-25, parent: the Arabic emergency reply said the team was alerted twice, and the English one
// gave the clinic's address and phone beside a direction to hospital.
test("an emergency reply says the alert once and never gives the clinic's address or phone", async () => {
  const phone = "+201000008960";
  reply = "لقد أبلغت فريق العيادة بحالتك. العنوان: شارع الجمهورية. تليفون: +201000009962.";
  const out = await say(phone, "والدي بيتنزف ومحتاج دكتور حالاً");
  assert.match(out, /مستشفى|طوارئ/, out);
  const alerts = out.match(/(?:أبلغت|ابلغت|تم إبلاغ|تم ابلاغ|فريق العيادة اتبلّغ|فريق العيادة اتبلغ)/gu) ?? [];
  assert.equal(alerts.length, 1, `the alert was said ${alerts.length} times: ${out}`);
  assert.doesNotMatch(out, /شارع الجمهورية|009962/, `the clinic's details went out on an emergency: ${out}`);

  const en = "+201000008961";
  reply = "The clinic team has been alerted. We are at 12 Republic Street, call +201000009962.";
  const outEn = await say(en, "my father is bleeding badly");
  assert.match(outEn, /hospital|A&E/i, outEn);
  assert.doesNotMatch(outEn, /Republic Street|009962/, `the clinic's details went out on an emergency: ${outEn}`);
});
