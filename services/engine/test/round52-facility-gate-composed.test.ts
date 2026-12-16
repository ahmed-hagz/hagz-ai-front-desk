/**
 * The facility gate, final shape (2026-12-13): no surgery on the model's reply.
 *
 * Every version that cut, stripped or pattern-matched the reply either let an invented fact through
 * or shredded a good message — one shipped version sent a patient the single word «فيه». Now, when
 * the patient's message names a facility subject, the model's text is discarded and the reply is
 * composed by the engine from what it owns: what the DATABASE says this turn did, and the clinic's
 * own record. Nothing from the model survives that turn.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r52-"));
process.env.DB_PATH = path.join(work, "r52.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { upsertKnowledgeBaseItem, listKnowledgeBase, deleteKnowledgeBaseItem } from "../src/db/knowledgeBase.js";
import { listNotifications } from "../src/db/notification.js";
import { createAppointment } from "../src/db/appointment.js";
import { createApp, guardFacilityReply, facilitySubjectIn } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "تمام.";
let action = "reply";
let slot: Record<string, string> | null = null;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: "booking", confidence: 0.9, action, reply, slot }) } }],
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

const NO_PARKING = "مفيش باركنج، بس فيه موقف جنب العيادة.";

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الجمهورية",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234222",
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

const notes = () => listNotifications(clinic.id, { limit: 1000 }).length;
let seq = 0;
const phone = () => `2010013500${String(++seq).padStart(2, "0")}`;
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });

function withParkingRecord(answer: string): () => void {
  upsertKnowledgeBaseItem({
    clinic_id: clinic.id,
    question_key: "parking",
    keywords: ["باركنج", "باركينج", "parking"],
    answer,
  } as any);
  return () => {
    for (const row of listKnowledgeBase(clinic.id)) {
      if (row.question_key === "parking") deleteKnowledgeBaseItem(row.id, clinic.id);
    }
  };
}

const none = { id: null, status: null, start_at: null };
const created = { id: "appt-1", status: "confirmed", start_at: `${today()}T10:00:00` };

test("the model's text never survives a facility turn, whatever it says", () => {
  // The form that shipped «فيه» to a patient, both halves reversed.
  for (const modelText of [
    "فيه باركنج مجاني وتم تأكيد موعدك بكرة 10:00.",
    "تم تأكيد موعدك بكرة 10:00 وفيه باركنج مجاني.",
    "اتحجزلك بكرة 10:00 وفيه باركنج",
    "موعدك اتأكد بكرة 10:00 وفيه باركنج",
    "Your appointment is confirmed for 10:00 and there is free parking.",
    "You're all booked for tomorrow at 10:00 and there is parking",
  ]) {
    const verdict = guardFacilityReply("فيه باركنج؟", modelText, clinic, { lang: "ar", before: none, after: created });
    assert.equal(verdict.action, "composed", `the model's text was used: ${modelText} -> ${JSON.stringify(verdict)}`);
    const text = verdict.action === "composed" ? verdict.text : "";
    assert.match(text, /تم حجز موعدك|Your appointment is booked/, `the booking was lost: ${text}`);
    assert.doesNotMatch(text, /مجاني|free parking/, `the model's facility claim survived: ${text}`);
    assert.doesNotMatch(text.trim(), /^فيه$/, "the patient was sent a fragment");
  }
});

test("a booking in the database produces the engine's own confirmation line", () => {
  const verdict = guardFacilityReply("فيه باركنج؟", "أيوه، فيه باركنج.", clinic, { lang: "ar", before: none, after: created });
  const text = verdict.action === "composed" ? verdict.text : "";
  assert.match(text, /تم حجز موعدك/, `no confirmation line: ${text}`);
  assert.match(text, /مش مسجلة عندي/, `no handoff line beside it: ${text}`);
  const moved = guardFacilityReply(
    "فيه باركنج؟",
    "x",
    clinic,
    { lang: "ar", before: { id: "appt-1", status: "confirmed", start_at: `${today()}T09:00:00` }, after: created },
  );
  assert.match(moved.action === "composed" ? moved.text : "", /تم تغيير معادك/, "a move was not reported as a move");
});

test("no action in the database: the reply is the record or the handoff, nothing else", () => {
  const cleanup = withParkingRecord(NO_PARKING);
  try {
    const withRecord = guardFacilityReply("فيه باركنج؟", "أيوه، فيه باركنج مجاني.", clinic, { lang: "ar", before: none, after: none });
    assert.equal(withRecord.action, "composed");
    assert.equal(withRecord.action === "composed" ? withRecord.text : "", NO_PARKING, "the record was not verbatim");
  } finally {
    cleanup();
  }
  const without = guardFacilityReply("فيه باركنج؟", "أيوه، فيه باركنج مجاني.", clinic, { lang: "ar", before: none, after: none });
  assert.equal(without.action, "handoff", `a non-answer passed: ${JSON.stringify(without)}`);
});

test("word boundaries: a lift is not «uplifting»", () => {
  assert.equal(facilitySubjectIn("العيادة مريحة والفريق uplifting")?.id, undefined, "«uplifting» matched a lift");
  assert.equal(facilitySubjectIn("فيه أسانسير؟")?.id, "elevator");
  assert.equal(facilitySubjectIn("هل فيه حمام؟")?.id, "toilet");
  // The gate itself: the patient asked about the lift, nothing is recorded, so the staff get it.
  const verdict = guardFacilityReply("فيه أسانسير؟", "العيادة مريحة جدا والفريق uplifting.", clinic, { lang: "ar", before: none, after: none });
  assert.equal(verdict.action, "handoff");
});

test("end to end: a parking question with a real booking gives the confirmation, not the model's text", async () => {
  const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  reply = "أيوه، فيه باركنج مجاني.";
  action = "book-something";
  slot = { start_at: `${tomorrow}T12:00:00`, end_at: `${tomorrow}T12:30:00` };
  try {
    const out = await say(phone(), "فيه باركنج؟");
    assert.doesNotMatch(out, /باركنج مجاني/, `the model's claim went out: ${out}`);
    assert.match(out, /تم حجز موعدك|مش مسجلة عندي/, `no engine-composed answer: ${out}`);
  } finally {
    action = "reply";
    slot = null;
  }
});

test("end to end: a parking question with no booking and no record hands off and queues a row", async () => {
  reply = "أيوه، فيه باركنج.";
  const before = notes();
  const out = await say(phone(), "فيه باركنج؟");
  assert.ok(notes() > before, "the question was not queued");
  assert.doesNotMatch(out, /أيوه، فيه باركنج/, `the model's answer went out: ${out}`);
});

test("end to end: a normal booking with no facility subject keeps the model's reply", async () => {
  reply = "تمام يا فندم، حجزتلك بكرة 10:00. تحب أبعتلك التفاصيل؟";
  const out = await say(phone(), "عايز أحجز بكرة");
  // The booking flow may answer with its own slot offer; what matters is that nothing was handed off.
  assert.ok(out.trim().length > 0, "the patient got silence");
  assert.doesNotMatch(out, /مش مسجلة عندي|فريق العيادة/, `a plain booking was handed off: ${out}`);
});

test("a statement that names the subject is gated the same way", async () => {
  reply = "أيوه، عندنا باركنج.";
  const before = notes();
  const out = await say(phone(), "سألت أمس عن الباركنج");
  assert.ok(notes() > before, "a statement naming parking was not gated");
  assert.doesNotMatch(out, /عندنا باركنج/, `the invented claim went out: ${out}`);
});

test("children and cash are not facility subjects", () => {
  assert.equal(facilitySubjectIn("عايز أحجز للأطفال"), null);
  assert.equal(facilitySubjectIn("can I book for cash"), null);
  assert.equal(facilitySubjectIn("عايز أحجز وأدفع كاش"), null);
});

test("parking is the words Egyptians use, and nothing else", () => {
  // A patient thanking the bot after a booking must not be handed off.
  for (const thanks of ["مبارك عليك الشهر", "بارك الله فيك", "شكراً جزيلاً"]) {
    assert.equal(facilitySubjectIn(thanks), null, `«${thanks}» was read as a parking question`);
  }
  for (const asked of ["فيه باركنج؟", "فيه الباركنج؟", "وباركنج؟", "فيه جراج؟", "فيه كراج؟", "فيه موقف سيارات؟", "فيه موقف السيارات؟"]) {
    assert.equal(facilitySubjectIn(asked)?.id, "parking", `«${asked}» was not read as parking`);
  }
  for (const other of ["فيه موقف؟", "الموقف صعب شوية", "خدت موقف من كلام الدكتور"]) {
    assert.equal(facilitySubjectIn(other), null, `«${other}» was read as parking`);
  }
});

test("a thank-you after a booking passes through untouched with no row", async () => {
  reply = "العفو، تحت أمرك في أي وقت.";
  const before = notes();
  const out = await say(phone(), "بارك الله فيك");
  assert.match(out, /تحت أمرك/, `a thank-you was replaced: ${out}`);
  assert.equal(notes(), before, "a thank-you wrote a notification row");
});

test("two subjects in one message are both answered, one row for the one without a record", async () => {
  const cleanup = withParkingRecord(NO_PARKING);
  try {
    reply = "تمام.";
    const before = notes();
    const out = await say(phone(), "فيه باركنج وواي فاي؟");
    assert.match(out, /موقف جنب العيادة/, `the parking record was not sent: ${out}`);
    assert.match(out, /مش مسجلة عندي/, `the wifi question was never answered: ${out}`);
    assert.equal(notes() - before, 1, `expected one row for the unrecorded subject, got ${notes() - before}`);
  } finally {
    cleanup();
  }
});

test("a dead-end record is no record", () => {
  const cleanup = withParkingRecord("اسأل في الاستقبال.");
  try {
    const verdict = guardFacilityReply("فيه باركنج؟", "x", clinic, { lang: "ar", before: none, after: none });
    assert.equal(verdict.action, "handoff", `a dead-end record was sent: ${JSON.stringify(verdict)}`);
  } finally {
    cleanup();
  }
});
