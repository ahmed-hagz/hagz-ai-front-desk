/**
 * Clinic notifications, the skipped-message counter and the handover queue (2026-12-09).
 *
 * The failure this suite pins: a patient message that the bot neither answered nor handed
 * off must be counted and visible, never dropped. And a booking must leave a dashboard
 * record whether or not WhatsApp can deliver anything.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo, type Server } from "node:http";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertKnowledgeBaseItem, deleteKnowledgeBaseItem } from "../src/db/knowledgeBase.js";
import { getClinic, upsertClinic } from "../src/db/clinic.js";
import { nowNaiveInZone } from "../src/booking.js";
import {
  getConversationState,
  resetConversationState,
  setHumanTakeover,
  upsertConversationState,
} from "../src/db/conversationState.js";
import {
  createNotification,
  listNotifications,
  unseenCounts,
  markNotificationsSeen,
  messageStats,
} from "../src/db/notification.js";
import { createUser } from "../src/db/user.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import { transientReply } from "../src/handoff.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-notif-"));
process.env.DB_PATH = path.join(work, "notif.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.PORTAL_SESSION_SECRET = "notif-test-secret-0123456789abcdef0123456789";
process.env.LLM_RETRY_MAX_MS = "200";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

let llmServer: Server | undefined;
let llmMode: "ok" | "empty" | "hours" | "offer" | "dead-ar" | "dead-en" = "ok";
let writerCalls = 0;
let inferenceCalls = 0;

function startLlmStub(): Promise<void> {
  llmServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      inferenceCalls++;
      if (llmMode === "empty") {
        res.setHeader("Content-Type", "application/json");
        res.end("");
        return;
      }
      const isWriter = body.includes("الرد المقرر:");
      if (isWriter) writerCalls++;
      const text = llmMode === "dead-en" ? "I do not have information about parking at this clinic."
        : llmMode === "dead-ar" ? "معنديش معلومات عن الركنة."
        : llmMode === "hours" ? "مواعيد العمل من 9:00 صباحاً إلى 6:00 مساءً. تفضل الصبح ولا بالليل؟"
        : llmMode === "offer" ? "بكرة عندي 9:00 صباحاً، 9:20 صباحاً، 9:40 صباحاً." : "أهلاً بك";
      if (isWriter) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
        return;
      }
      const reply = { intent: llmMode === "offer" ? "book" : "greet", confidence: 0.9, action: "reply", reply: text, reason: null };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  return new Promise((resolve) => llmServer!.listen(0, "127.0.0.1", () => resolve()));
}

function event(app: ReturnType<typeof createApp>, phone: string, text: string) {
  return request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      // The engine serves a clinic-less message only when the install has exactly one clinic
      // (2026-12-11); this file creates a second one, so the event states its clinic like the
      // gateway does.
      payload: {
        clinic_id: 1, phone,
        msgText: text,
        isMedia: false,
        kind: "text",
        ts: new Date().toISOString(),
        clinic_id: getClinic()?.id,
      },
    });
}

before(async () => {
  // Pinned (2026-12-16): this fixture needs several bookable hours TODAY, so it went red once the
  // afternoon ran out of slots. A fixed morning makes "today" a day with a full grid.
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llmServer!.address() as AddressInfo).port}`;
  upsertClinic({ name: "عيادة التنبيهات", address: "شارع ١", working_hours: WORKING, slot_minutes: 20, tz: "Africa/Cairo" });
});

after(() => {
  setEngineNow(null);
  resetDbInstance();
  if (llmServer) llmServer.close();
  rmSync(work, { recursive: true, force: true });
});

test("create / list / unseen / mark seen, all clinic-scoped", () => {
  const clinic = getClinic()!;
  const other = getDbInstance()
    .prepare("INSERT INTO clinic (name, address, phone, slug, status, working_hours, slot_minutes, tz) VALUES (?,?,?,?,?,?,?,?)")
    .run("عيادة تانية", "شارع ٢", "+201000000099", "notif-other", "active", JSON.stringify(WORKING), 20, "Africa/Cairo");
  const otherId = Number(other.lastInsertRowid);

  const id = createNotification({ clinic_id: clinic.id, kind: "booking", phone: "0111", patient_name: "أحمد" });
  assert.ok(id && id > 0);
  createNotification({ clinic_id: otherId, kind: "skipped", phone: "0222", message: "مش فاهم" });

  const mine = listNotifications(clinic.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].kind, "booking");
  assert.equal(mine[0].patient_name, "أحمد");
  assert.equal(mine[0].seen_at, null);

  const counts = unseenCounts(clinic.id);
  assert.equal(counts.total, 1);
  assert.equal(counts.booking, 1);

  // The other clinic's skipped row must not leak into this clinic's counts.
  assert.equal(unseenCounts(otherId).skipped, 1);
  assert.equal(unseenCounts(clinic.id).skipped, 0);

  assert.equal(markNotificationsSeen(clinic.id), 1);
  assert.equal(unseenCounts(clinic.id).total, 0);
  assert.equal(unseenCounts(otherId).total, 1, "marking clinic A's rows touched clinic B");
});

test("a patient message during takeover is recorded, and the bot speaks once", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const phone = "01122223333";
  // A conversation row exists only after the patient's first message, and that is what
  // staff toggle: send one first, exactly like a real chat.
  await event(app, phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinic.id);

  // One holding line per takeover session (2026-12-10): on WhatsApp, total silence reads as a
  // dead number. The first message after the takeover is acknowledged; the rest stay silent
  // (that half is asserted in restart-survival.test.ts, where a second message follows).
  const res = await event(app, phone, "لو سمحت عايز أتكلم مع حد");
  assert.equal(res.status, 200);
  assert.equal(res.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "the first message after a takeover gets the holding line");

  const rows = listNotifications(clinic.id, { unseenOnly: true, kinds: ["takeover"] });
  const row = rows.find((r) => r.phone === phone);
  assert.ok(row, "the patient's message was not recorded");
  assert.equal(row!.message, "لو سمحت عايز أتكلم مع حد");

  setHumanTakeover(phone, false, clinic.id);
});

test("an empty bot reply is counted as skipped, and the patient still gets a sentence", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const phone = "01144445555";
  llmMode = "empty";
  try {
    // Pick an unrecorded topic. A known clinic fact or a greeting no longer calls the model.
    const res = await event(app, phone, "فيه باركينج؟");
    assert.equal(res.status, 200);
    assert.ok(String(res.body.reply || "").trim().length > 0, "the patient got silence");
  } finally {
    llmMode = "ok";
  }

  const skipped = listNotifications(clinic.id, { kinds: ["skipped"] }).filter((r) => r.phone === phone);
  assert.equal(skipped.length, 1, "the unanswered message was not counted");
  assert.equal(skipped[0].message, "فيه باركينج؟");
});

test("message log counts what actually happened", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const phone = "01166667777";
  await event(app, phone, "السلام عليكم");
  const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const stats = messageStats(clinic.id, since);
  assert.ok(stats.inbound >= 1, "inbound message not logged");
  assert.ok(stats.outbound >= 1, "bot reply not logged");
});

test("the takeover holding line is sent once, and survives the turn's own context write, a hand-back and a re-escalate", async () => {
  // 2026-12-11, second attempt at the same symptom. The first fix cleared the marker only on a
  // real transition, but the marker lived inside `context`, and the conversation flow rewrites
  // `context` on every turn: the patient's own history write dropped it and the line repeated.
  // The marker is now its own column, so this test also writes a fresh context between messages
  // exactly as the flow does. Its own phone, so the queue assertions in the next test keep seeing
  // the message they expect.
  const app = createApp();
  const clinic = getClinic()!;
  const phone = "01122229999";
  await event(app, phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinic.id);

  const first = await event(app, phone, "ممكن أتكلم مع حد؟");
  assert.equal(first.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "no holding line on the first message");
  assert.ok(getConversationState(phone, clinic.id)?.takeover_holding_at, "the marker was not stored on the row");

  // What every turn does to `context`: replace it with the running history.
  upsertConversationState(
    phone,
    { state: "escalate", context: { history: [{ role: "user", content: "ممكن أتكلم مع حد؟" }] } },
    clinic.id,
  );
  const second = await event(app, phone, "ممكن حد يرد؟");
  assert.equal(second.body.reply, "", "the holding line repeated after the turn rewrote the context");

  // What the escalate paths do on every later turn.
  setHumanTakeover(phone, true, clinic.id);
  const third = await event(app, phone, "لو سمحت");
  assert.equal(third.body.reply, "", "the holding line repeated after a redundant takeover call");

  // A real hand-back still returns the chat to the bot.
  setHumanTakeover(phone, false, clinic.id);
  const back = await event(app, phone, "عايز أحجز");
  assert.ok(String(back.body.reply || "").trim().length > 0, "the bot stayed silent after the hand-back");

  // Escalating the same conversation again stays quiet: the patient has already been told once.
  setHumanTakeover(phone, true, clinic.id);
  const again = await event(app, phone, "لو سمحت");
  assert.equal(again.body.reply, "", "the holding line repeated after a re-escalate");

  // A stale conversation is a new conversation, so the next takeover greets the patient again.
  resetConversationState(phone, clinic.id);
  setHumanTakeover(phone, true, clinic.id);
  const fresh = await event(app, phone, "السلام عليكم");
  assert.equal(fresh.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "a stale reset did not clear the marker");
});

test("the takeover holding line is sent once when WhatsApp sends the chat id in JID form", async () => {
  // WhatsApp hands the engine `201234567890@c.us`; the dashboard and the operator endpoints use
  // the bare number, and the holding-line marker was written to the row in one form and looked
  // for in the other, so it went out on every message (2026-12-11). Its own phone.
  const app = createApp();
  const clinic = getClinic()!;
  const jid = "01122228888@c.us";
  await event(app, jid, "السلام عليكم");
  setHumanTakeover(jid, true, clinic.id);

  const first = await event(app, jid, "ممكن أتكلم مع حد؟");
  assert.equal(first.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "no holding line on the first message");

  const second = await event(app, jid, "ممكن حد يرد؟");
  assert.equal(second.body.reply, "", "the holding line repeated when the row was keyed by the JID");

  // The dashboard hands the chat back under the bare number, and the marker still holds.
  setHumanTakeover(jid.replace(/@.*$/, ""), false, clinic.id);
  const back = await event(app, jid, "عايز أحجز");
  assert.ok(String(back.body.reply || "").trim().length > 0, "the bot stayed silent after a hand-back by the bare number");
});

test("handover queue shows the patient's message and the WhatsApp window", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const owner = createUser({
    clinic_id: clinic.id,
    email: "queue-owner@clinic.test",
    password: "secret123",
    role: "owner",
  });
  const token = signPortalToken({
    userId: owner.id,
    clinicId: clinic.id,
    email: owner.email,
    role: owner.role,
  });

  const res = await request(app).get("/api/portal/handover").set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 200);
  const queue = res.body.queue as Array<Record<string, unknown>>;
  assert.ok(queue.length >= 1, "the queue is empty although patients are waiting");

  const waiting = queue.find((q) => q.phone === "01122223333");
  assert.ok(waiting, "the takeover conversation is missing from the queue");
  assert.equal(waiting!.patient_message, "لو سمحت عايز أتكلم مع حد");
  assert.equal(waiting!.needs, "reply");
  assert.ok(typeof waiting!.minutes_left === "number");
  assert.ok(waiting!.window_expires_at, "no 24h window given");
});

test("notifications API: unseen counts, then mark all seen", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const owner = createUser({
    clinic_id: clinic.id,
    email: "notif-owner@clinic.test",
    password: "secret123",
    role: "owner",
  });
  const token = signPortalToken({
    userId: owner.id,
    clinicId: clinic.id,
    email: owner.email,
    role: owner.role,
  });

  const first = await request(app).get("/api/portal/notifications").set("Authorization", `Bearer ${token}`);
  assert.equal(first.status, 200);
  assert.ok(first.body.unseen.total >= 2);
  assert.ok(typeof first.body.stats.inbound_24h === "number");

  const marked = await request(app)
    .post("/api/portal/notifications/seen")
    .set("Authorization", `Bearer ${token}`)
    .send({});
  assert.equal(marked.status, 200);
  assert.ok(marked.body.marked >= 1);

  const after = await request(app).get("/api/portal/notifications").set("Authorization", `Bearer ${token}`);
  assert.equal(after.body.unseen.total, 0);
});

test("an explicit request for a person queues a real takeover even when the provider is down", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  // The expected line comes from the engine's own constant, not a copy of it: the wording was made
  // usable on 2026-12-15 (it now says the message is saved and offers to carry the booking on), and
  // a copied literal turns a wording change into a false failure instead of checking that the
  // patient-facing fallback is the handoff line.
  for (const [phone, text, expected] of [
    ["01145670881", "Can I talk to a person?", transientReply("en")],
    ["01145670882", "عايز أكلم حد", transientReply("ar")],
  ]) {
    llmMode = "empty";
    try {
      const first = await event(app, phone, text);
      assert.equal(first.status, 200);
      assert.equal(first.body.reply, expected);
      assert.equal(getConversationState(phone, clinic.id)?.state, "escalate");
      assert.ok(getConversationState(phone, clinic.id)?.human_takeover);
      const rows = listNotifications(clinic.id).filter((r) => r.phone === phone);
      assert.deepEqual(rows.map((r) => r.kind), ["takeover"]);
      assert.equal(rows[0].message, text);
      assert.equal((await event(createApp(), phone, "I want to book an appointment")).body.reply, "");
    } finally {
      llmMode = "ok";
    }
  }
});

test("short booking follow-ups narrow a saved offer even if the provider stops answering", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const phone = "01145670883";
  const db = getDbInstance();
  const prior = db.prepare("SELECT doctors FROM clinic WHERE id = ?").get(clinic.id) as { doctors: string };
  db.prepare("UPDATE clinic SET doctors = ? WHERE id = ?").run(JSON.stringify([{ name: "د. منى", specialty: "أسنان" }]), clinic.id);
  // The next short response must use the calendar even when the provider is unavailable.
  await event(app, phone, "عايز أحجز");
  llmMode = "empty";
  try {
    const day = await event(app, phone, "بكرة");
    assert.match(day.body.reply, /9:00 صباحاً.*؟/);
    const before = getConversationState(phone, clinic.id)?.context;
    const offered = before?.offeredSlots as {day:string;times:string[]} | undefined;
    const held = before?.proposedSlot as {start_at:string} | undefined;
    assert.ok(offered?.times.length === 3 || held);
    const morning = await event(app, phone, "الصبح");
    assert.match(morning.body.reply, /^تمام، .+ الساعة 9:00 صباحاً من مواعيد الصبح\. يناسبك ده ولا أقولك وقت تاني؟$/);
    assert.equal(getConversationState(phone, clinic.id)?.state, "confirming");
    const proposed = getConversationState(phone, clinic.id)?.context?.proposedSlot as {start_at:string};
    // A fixed day, not the engine's own record compared with itself (2026-12-13): the reply said
    // «بكرة», so the held slot must be tomorrow whatever the engine thinks it offered.
    const tomorrowInCairo = new Date(
      Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    assert.equal(proposed.start_at.slice(0, 10), tomorrowInCairo, "the day the patient was told");
    const repeat = await event(app, phone, "الصبح");
    assert.match(repeat.body.reply, /^لو 9:00 صباحاً .+ يناسبك قول «أيوه»، أو قولي الساعة اللي تريحك\.$/);
    assert.deepEqual(getConversationState(phone, clinic.id)?.context?.proposedSlot, proposed);
    const row = db.prepare("SELECT count(*) AS n FROM appointment WHERE phone = ?").get(phone) as { n: number };
    assert.equal(row.n, 0);
    assert.equal(listNotifications(clinic.id).filter((r) => r.phone === phone).length, 0);
  } finally {
    llmMode = "ok";
    db.prepare("UPDATE clinic SET doctors = ? WHERE id = ?").run(prior.doctors, clinic.id);
  }
});

test("explicit receptionist questions stay accurate under provider failure", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const db = getDbInstance();
  const prior = db.prepare("SELECT working_hours, name_en, doctors FROM clinic WHERE id = ?").get(clinic.id) as { working_hours: string; name_en: string | null; doctors: string };
  db.prepare("UPDATE clinic SET working_hours = ?, name_en = ?, doctors = ? WHERE id = ?").run(
    JSON.stringify({...WORKING, fri: []}), "Nour Dental Clinic", JSON.stringify([{ name: "د. منى عبد الرحمن", specialty: "أسنان" }]), clinic.id,
  );
  llmMode = "empty";
  try {
    assert.match((await event(app, "01145670884", "انتوا فاتحين الجمعة؟")).body.reply, /^العيادة مقفولة الجمعة [^؟]+\.$/);
    assert.equal((await event(app, "01145670885", "انا بقالي ساعة بستنى رد")).body.reply, "معلش على التأخير. أقدر أساعدك في إيه؟");
    assert.equal((await event(app, "01145670985", "I have been waiting an hour for a reply")).body.reply, "Sorry you had to wait. What can I help you with?");
    assert.equal((await event(app, "01145670886", "Hi")).body.reply, "Hi, welcome to Nour Dental Clinic. How can I help?");
    assert.equal((await event(app, "01145670886", "Hi")).body.reply, "Hi, how can I help?");
    assert.equal((await event(app, "01145670887", "عايز الدكتور فلان")).body.reply, "مفيش عندنا دكتور بالاسم ده. المتاح د. منى عبد الرحمن. تحب تحجز؟");
    // Use an all-open fixture for a relative-date test, even when tomorrow is Friday.
    db.prepare("UPDATE clinic SET working_hours = ? WHERE id = ?").run(JSON.stringify(WORKING), clinic.id);
    for (const phone of ["01145670981", "01145670982", "01145670983"]) {
      const plain = await event(app, phone, "I want to book tomorrow");
      assert.match(plain.body.reply, /^I have 9:00 AM, 9:20 AM, 9:40 AM on .+\. Which time suits you\?$/);
      assert.equal(getConversationState(phone, clinic.id)?.state, "choosing_slot");
      assert.ok(!getConversationState(phone, clinic.id)?.human_takeover);
      assert.equal(listNotifications(clinic.id).filter(r => r.phone === phone).length, 0);
      assert.equal((db.prepare("SELECT count(*) AS n FROM appointment WHERE phone = ?").get(phone) as { n:number }).n, 0);
    }
    const offer = await event(app, "01145670888", "i want book tomorow morning early if ok");
    assert.match(offer.body.reply, /^I have 9:00 AM, 9:20 AM, 9:40 AM on .+\. Which time suits you\?$/);
  } finally {
    llmMode = "ok";
    db.prepare("UPDATE clinic SET working_hours = ?, name_en = ?, doctors = ? WHERE id = ?").run(prior.working_hours, prior.name_en, prior.doctors, clinic.id);
  }
});


test("new booking intent in both languages reaches the calendar, never either model", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const db = getDbInstance();
  const prior = db.prepare("SELECT doctors FROM clinic WHERE id = ?").get(clinic.id) as { doctors: string };
  db.prepare("UPDATE clinic SET doctors = ? WHERE id = ?").run(JSON.stringify([{ name: "د. منى", specialty: "أسنان" }]), clinic.id);
  const writerBefore = process.env.REPLY_WRITER;
  process.env.REPLY_WRITER = "on";
  try {
    const requests = [
      "عايز أحجز", "عايز أحجز موعد", "ممكن موعد بكرة؟", "أحجز", "عايز موعد",
      "I want to book", "book me in for tomorrow morning", "can I get an appointment tomorrow",
      "I'd like to book", "appointment please",
    ];
    const count = inferenceCalls;
    for (const [run, mode] of ["empty", "hours", "offer"].entries()) {
      llmMode = mode as typeof llmMode;
      for (const [i, text] of requests.entries()) {
        const phone = `01145672${run}${String(i).padStart(2, "0")}`;
        const res = await event(app, phone, text);
        assert.equal(res.status, 200, text);
        assert.equal((String(res.body.reply).match(/\d{1,2}:\d{2}/g) ?? []).length, 3, text);
        assert.match(res.body.reply, i < 5 ? /أنهي وقت يناسبك؟$/ : /Which time suits you\?$/, text);
        const state = getConversationState(phone, clinic.id);
        assert.equal(state?.state, "choosing_slot", text);
        assert.equal((state?.context?.offeredSlots as { times:string[] }).times.length, 3, text);
        assert.ok(!state?.human_takeover, text);
        assert.equal(listNotifications(clinic.id).filter(r => r.phone === phone).length, 0, text);
        assert.equal((db.prepare("SELECT count(*) AS n FROM appointment WHERE phone = ?").get(phone) as {n:number}).n, 0, text);
      }
    }
    assert.equal(inferenceCalls, count, "no planner or writer calls on any opener");
    const hours = await event(app, "01145670993", "انتوا فاتحين الجمعة؟");
    assert.doesNotMatch(hours.body.reply, /[؟?]/);
    const before = writerCalls;
    llmMode = "ok";
    await event(app, "01145670994", "شكرا");
    assert.equal(writerCalls, before + 1, "control: the writer is enabled for ordinary replies");
  } finally {
    if (writerBefore === undefined) delete process.env.REPLY_WRITER;
    else process.env.REPLY_WRITER = writerBefore;
    llmMode = "ok";
    db.prepare("UPDATE clinic SET doctors = ? WHERE id = ?").run(prior.doctors, clinic.id);
  }
});


test("known clinic facts, greeting and offers cannot fall through to escalation", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const db = getDbInstance();
  const prior = db.prepare("SELECT doctors, price_list, address_en FROM clinic WHERE id = ?").get(clinic.id) as { doctors:string; price_list:string; address_en: string|null };
  db.prepare("UPDATE clinic SET doctors = ?, price_list = ?, address_en = ? WHERE id = ?").run(
    JSON.stringify([{ name: "د. منى", specialty: "أسنان" }]),
    JSON.stringify([{service: "كشف أسنان", price: 400, currency: "EGP"}, {service: "تنظيف", price: 800, currency: "EGP"}]),
    "25 Test Street", clinic.id,
  );
  const checks: [string, RegExp][] = [
    ["بكام؟", /400 جنيه/], ["بكام الكشف؟", /400 جنيه/], ["الكشف بكام", /400 جنيه/], ["سعر الكشف كام", /400 جنيه/],
    ["How much is a checkup?", /400 EGP/], ["What does a consultation cost?", /400 EGP/],
    ["التنظيف بكام؟", /800 جنيه/], ["What is your address?", /25 Test Street/], ["العيادة فين؟", /العنوان:/],
    ["What are your opening hours?", /from 9:00 AM to 6:00 PM/], ["مين الدكاترة عندكم؟", /منى/],
    ["Who are your doctors?", /Our doctors: Dr\./], ["السلام عليكم", /أقدر أساعدك في إيه؟$/],
    ["do you have anything tomorrow?", /9:00 AM.*Which time suits you\?$/],
  ];
  const before = inferenceCalls;
  llmMode = "empty";
  try {
    for (let round = 0; round < 4; round++) {
      for (const [i,[text, expected]] of checks.entries()) {
        const phone = `0114572${round}${String(i).padStart(3, "0")}`;
        const res = await event(app, phone, text);
        assert.equal(res.status, 200, text);
        assert.match(res.body.reply, expected, text);
        if (i < 6) assert.doesNotMatch(res.body.reply, /800/);
        assert.equal(listNotifications(clinic.id).filter(r => r.phone === phone).length, 0, text);
      }
    }
    assert.equal(inferenceCalls, before, "known facts, complete greetings and calendar offers need neither model");
    const again = await event(app, "01145720012", "السلام عليكم");
    assert.equal(again.body.reply, "وعليكم السلام. أقدر أساعدك في إيه؟");
  } finally {
    llmMode = "ok";
    db.prepare("UPDATE clinic SET doctors = ?, price_list = ?, address_en = ? WHERE id = ?").run(prior.doctors, prior.price_list, prior.address_en, clinic.id);
  }
});


test("Arabic hello forms always invite a reply, unrecorded insurance really queues for staff", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const greetings = ["الو", "هاي", "ألو", "ازيك", "صباح الخير", "مساء الخير"];
  const insurance = ["Do you take insurance?", "is insurance accepted?", "do you accept insurance?", "بتقبلوا التأمين؟", "عندكم تأمين؟", "هل التأمين مقبول؟"];
  const before = inferenceCalls;
  llmMode = "empty";
  try {
    for (let round = 0; round < 4; round++) {
      for (const [i,text] of greetings.entries()) {
        const phone = `0114573${round}00${i}`;
        const response = await event(app, phone, text);
        assert.match(response.body.reply, /أقدر أساعدك في إيه؟$/);
        assert.equal(listNotifications(clinic.id).filter(r => r.phone === phone).length, 0);
      }
      for (const [i,text] of insurance.entries()) {
        const phone = `0114574${round}00${i}`;
        const response = await event(app, phone, text);
        assert.match(response.body.reply, i < 3 ? /passed your question to the clinic team so they can reply here/ : /بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا/);
        const rows = listNotifications(clinic.id).filter(r => r.phone === phone);
        assert.equal(rows.length, 1, text);
        assert.equal(rows[0].detail?.reason, "unrecorded_question");
        assert.equal(rows[0].bot_reply, response.body.reply);
        assert.ok(!getConversationState(phone, clinic.id)?.human_takeover);
      }
    }
    assert.equal(inferenceCalls, before);
    const saved = upsertKnowledgeBaseItem({ clinic_id: clinic.id, question_key: "Insurance", keywords: ["insurance"], answer: "We accept Plan A." });
    try {
      const phone = "01145742099";
      assert.equal((await event(app, phone, "Do you take insurance?")).body.reply, "We accept Plan A.");
      assert.equal(listNotifications(clinic.id).filter(r => r.phone === phone).length, 0);
    } finally { deleteKnowledgeBaseItem(saved.id, clinic.id); }
  } finally { llmMode = "ok"; }
});

test("bare missing-information prose from either model never reaches the patient", async () => {
  const app = createApp();
  const clinic = getClinic()!;
  const prior = process.env.REPLY_WRITER;
  process.env.REPLY_WRITER = "on";
  const writerBefore = writerCalls;
  try {
    for (const [phone, mode, ask] of [
      ["01145743091", "dead-en", "Is there parking?"],
      ["01145743092", "dead-ar", "فيه باركينج؟"],
    ] as const) {
      llmMode = mode;
      const result = await event(app, phone, ask);
      assert.match(result.body.reply, /passed your question to the clinic team|بعتّ سؤالك لفريق العيادة/);
      const rows = listNotifications(clinic.id).filter(r => r.phone === phone);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].detail?.reason, "unrecorded_question");
    }
    assert.ok(writerCalls > writerBefore);
  } finally {
    llmMode = "ok";
    if (prior === undefined) delete process.env.REPLY_WRITER;
    else process.env.REPLY_WRITER = prior;
  }
});
