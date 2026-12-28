/**
 * A patient in pain reaches the clinic, and the row dedupe behaves (2026-12-13).
 *
 * «ضرسي بيوجعني» was answered with a catalogue of services and a booking offer, and no row was
 * written: nobody at the clinic knew someone was hurting. The same question inside the window must
 * stay one row; a different question, or the same one after the window, is a new row.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r55-"));
process.env.DB_PATH = path.join(work, "r55.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "تمام.";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: "other", confidence: 0.9, action: "reply", reply, slot: null }) } }],
        }),
      );
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
}

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الجمهورية",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234999",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
});

after(() => {
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string })?.reply ?? "");
}

const notes = (phone?: string) =>
  listNotifications(clinic.id, { limit: 1000 }).filter((n) => (phone ? (n as any).phone === phone : true));
let seq = 0;
const phone = () => `2010016800${String(++seq).padStart(2, "0")}`;

test("«ضرسي بيوجعني» reaches the clinic and offers to book, not a catalogue", async () => {
  const p = phone();
  reply = "مفيش عندنا حشو في العيادة. اللي بنقدمه: Dental checkup. تحب تحجز أيه؟";
  const out = await say(p, "ضرسي بيوجعني");
  assert.equal(notes(p).length, 1, `no row for a patient in pain: ${JSON.stringify(notes(p))}`);
  assert.doesNotMatch(out, /اللي بنقدمه|Dental checkup/, `a catalogue went out: ${out}`);
  assert.match(out, /أحجزلك|أقرب ميعاد/, `no booking offer: ${out}`);
});

test("the English pain message is the same", async () => {
  const p = phone();
  reply = "We don't offer fillings at this clinic. What we do offer: Dental checkup. Which one would you like?";
  const out = await say(p, "my tooth hurts badly");
  assert.equal(notes(p).length, 1, "no row for a patient in pain");
  assert.doesNotMatch(out, /What we do offer/, `a catalogue went out: ${out}`);
  assert.match(out, /nearest appointment|book/i, `no booking offer: ${out}`);
});

test("a message that is not urgent writes no row", async () => {
  const p = phone();
  reply = "العيادة في ١٢ شارع الجمهورية.";
  await say(p, "شكراً");
  assert.equal(notes(p).length, 0, "an ordinary message wrote a row");
});

test("the same question twice inside the window is one row", async () => {
  const p = phone();
  reply = "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
  await say(p, "فيه واي فاي؟");
  await say(p, "فيه واي فاي؟");
  assert.equal(notes(p).length, 1, `the same question queued twice: ${notes(p).length}`);
});

test("a different question is a new row", async () => {
  const p = phone();
  reply = "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
  await say(p, "فيه واي فاي؟");
  await say(p, "فيه صيدلية جنبكم؟");
  assert.equal(notes(p).length, 2, `a different question was swallowed: ${notes(p).length}`);
});

test("the same question after the window is a new row", async () => {
  const p = phone();
  reply = "المعلومة دي مش مسجلة عندي. بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.";
  await say(p, "فيه واي فاي؟");
  // Age the first row past the ten-minute window.
  const old = new Date(Date.now() - 20 * 60_000).toISOString();
  getDbInstance()
    .prepare("UPDATE notification SET created_at = ? WHERE clinic_id = ? AND phone = ?")
    .run(old, clinic.id, p);
  await say(p, "فيه واي فاي؟");
  assert.equal(notes(p).length, 2, `the window never expires: ${notes(p).length}`);
});

test("the patient decides: a stated symptom makes it urgent, and the advice is kept", async () => {
  // 2026-12-15 (parent): urgency is a property of the patient's message, never of the model's reply.
  // «نازف من امبارح» is the patient saying it, so this turn is urgent whatever the reply says.
  const p = phone();
  reply = "الأعراض دي بتتطلب توجه للطوارئ فوراً. خد بالك من نفسك.";
  const out = await say(p, "نازف من امبارح");
  assert.equal(notes(p).length, 1, "a stated symptom wrote no row");
  assert.match(out, /طوارئ/, `the emergency advice was dropped: ${out}`);
  // This assertion moved on 2026-12-25 (parent): it used to require a booking offer beside the
  // emergency advice. An offer next to "go to A&E" reads as an alternative to going, so an emergency
  // turn now carries the direction and nothing to wait for.
  assert.doesNotMatch(out, /أحجزلك|أقرب ميعاد/, `a booking offer went out on an emergency turn: ${out}`);
});

test("someone else's pain is not this patient's emergency", async () => {
  const p = phone();
  reply = "Your friend should see a dentist when they can.";
  await say(p, "my friend has a toothache");
  assert.equal(notes(p).length, 0, "a third party's toothache wrote a row");
});

test("a past injury is not a present emergency", async () => {
  const p = phone();
  reply = "لو الألم مستمر، استشر طبيب.";
  await say(p, "وجعت رجلي في الجيم الشهر اللي فات");
  assert.equal(notes(p).length, 0, "a past injury wrote a row");
});

test("somebody else in trouble now is an emergency row, whoever the patient is", async () => {
  // 2026-12-24, parent: this test used to assert no row at all for «my friend is bleeding badly».
  // That assertion moved, and the reason is his rule: a message reporting that someone is in trouble
  // now writes an emergency row, because a receptionist must see it. What the old test was protecting
  // against - a reply about someone else's emergency turning this chat urgent - is still covered by
  // the two cases below, and by the reply never being the signal.
  const p = phone();
  reply = "Your friend needs emergency care now — go to the nearest hospital.";
  await say(p, "my friend is bleeding badly");
  const rows = notes(p);
  assert.equal(rows.length, 1, "a third party in trouble now wrote no row");
  assert.equal(rows[0].kind, "emergency");

  const ar = phone();
  reply = "ده محتاج طوارئ فوراً، روح أقرب مستشفى.";
  await say(ar, "والدي بيتنزف ومحتاج دكتور حالاً");
  assert.equal(notes(ar).length, 1, "a bleeding parent wrote no row");
  assert.equal(notes(ar)[0].kind, "emergency");
});

test("a hypothetical question and a handled injury write nothing", async () => {
  // The part of the Dec 15 rule that stays: nobody is in trouble now.
  const hypo = phone();
  reply = "لو حد بيتنزف، روحوا أقرب مستشفى على طول.";
  await say(hypo, "لو حد بيتنزف أعمل إيه؟");
  assert.equal(notes(hypo).length, 0, "a hypothetical question wrote a row");

  const past = phone();
  reply = "الحمد لله إنه بقى أحسن. تحب تحجز كشف؟";
  await say(past, "ابني اتعور الأسبوع اللي فات وبقى أحسن");
  assert.equal(notes(past).length, 0, "an injury that is already handled wrote a row");
});

test("a no-show acknowledgement always offers to book again", async () => {
  const p = phone();
  reply = "شكراً، سجلت إنك مجتش الموعد.";
  const out = await say(p, "معلش مجتش");
  assert.match(out, /ميعاد جديد|أحجزلك/, `no offer to rebook: ${out}`);
});

// 2026-12-15: the clinic in this file lists only «كشف», so a question about sensitive teeth is a
// treatment the clinic does not list. The engine now says so plainly and queues the question, which
// is a missing-information row (not an urgent one) — the model's own "yes" for a treatment the clinic
// does not offer is exactly what the clinic's data now prevents. The urgent-row rule these two tests
// were written for is still checked by the emergency-service test below.
test("a service question whose reply says \"come in soon\" writes no urgent row", async () => {
  // Live on gemini, 2026-12-14: "Do you treat sensitive teeth?" was answered with a reply that said
  // the patient should come in soon, and the word "immediately"-class wording wrote an urgent row
  // for a question about a service. Only an emergency SERVICE in the reply makes a turn urgent.
  const p = phone();
  // The clinic in this file lists «كشف» only, so the question has to be about a listed service for the
  // "answered, no row" rule to apply (2026-12-15): an unlisted treatment is queued by its own test.
  reply = "Yes, we do a checkup. If it is bothering you, come in soon and we will take a look right away.";
  const out = await say(p, "Do you do a checkup?");
  assert.equal(notes(p).length, 0, `a service question about a listed treatment wrote a row: ${out}`);
});

test("the same reply pointing at an emergency service is still urgent", async () => {
  const p = phone();
  reply = "That sounds like it needs the emergency department right away.";
  await say(p, "my gum is bleeding");
  assert.equal(notes(p).length, 1, "an emergency service in the reply must still reach the clinic");
});

test("a reply that promises the team will follow up writes the row before it is sent", async () => {
  // Verifier, 2026-12-14: «بعتّ سؤالك لفريق العيادة» went out with nothing queued.
  const p = phone();
  reply = "بعتّ سؤالك لفريق العيادة وهيردوا عليك هنا في الشات.";
  await say(p, "بتعالجوا حساسية الأسنان؟");
  assert.equal(notes(p).length, 1, "a promise with no row is a promise nobody keeps");
});

test("a reply that defers a medical question to the visit writes a row too", async () => {
  const p = phone();
  reply = "Dr. Mona Abdelrahman will answer your medical questions at your visit.";
  await say(p, "Do you treat sensitive teeth?");
  assert.equal(notes(p).length, 1, "the dismissive line must still reach the clinic");
});

test("an ordinary answered reply writes no row", async () => {
  // A treatment the clinic DOES list is answered from its own sheet with no row at all (2026-12-15):
  // the model's reply is not used for this, the clinic's data is.
  const p = phone();
  reply = "Yes, we treat a checkup. Would you like to book one?";
  await say(p, "Do you do a checkup?");
  assert.equal(notes(p).length, 0, "a real answer from the clinic's own list is not a handoff");
});
