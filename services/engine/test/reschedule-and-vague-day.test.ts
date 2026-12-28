/**
 * Two defects the live box found on 2026-12-23, both against rules already settled:
 * - a reschedule onto a taken time was deflected to the clinic team instead of answered as taken;
 * - a vague «الأسبوع الجاي» printed a list of days and times instead of hours and one question.
 * A reschedule is the same decision as a booking, so it goes through the same function, and the
 * current row is untouched until the patient confirms the move.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-rs-"));
process.env.DB_PATH = path.join(work, "rs.db");

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import type { Clinic } from "../src/db/clinic.js";
import { createAppointment, getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import { runModelFirstTurn } from "../src/modelTurn.js";

let clinic: Clinic;
const hours: Record<string, string[][]> = {};
for (const day of ["sun", "mon", "tue", "wed", "thu", "sat"]) hours[day] = [["10:00", "14:00"], ["17:00", "21:00"]];

before(() => {
  getDbInstance();
  clinic = createClinic({
    name: "عيادة التغيير", address: "شارع 3", phone: "+201000000931",
    working_hours: hours, slot_minutes: 20, tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }],
  } as never) as Clinic;
});

after(() => rmSync(work, { recursive: true, force: true }));

const patient = "201001730001";
const other = "201001730002";

beforeEach(() => {
  setEngineNow(new Date("2026-12-20T08:00:00Z")); // 10:00 Cairo, Sunday
  getDbInstance().prepare("DELETE FROM reminder WHERE clinic_id = ?").run(clinic.id);
  getDbInstance().prepare("DELETE FROM appointment WHERE clinic_id = ?").run(clinic.id);
  createAppointment({ clinic_id: clinic.id, phone: patient, name: "سعيد فؤاد",
    start_at: "2026-12-21T19:40:00", end_at: "2026-12-21T20:00:00", doctor_name: "د. كريم", status: "confirmed" } as never);
  createAppointment({ clinic_id: clinic.id, phone: other, name: "منى عبد الله",
    start_at: "2026-12-21T19:00:00", end_at: "2026-12-21T19:20:00", doctor_name: "د. كريم", status: "confirmed" } as never);
});

const say = async (text: string, history: Array<{ role: "user" | "assistant"; content: string }> = []) =>
  runModelFirstTurn(clinic, patient, text, history, { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });

const mine = () => getActiveAppointmentByPhone(patient, clinic.id);
const count = () => (getDbInstance().prepare("SELECT COUNT(*) AS n FROM appointment WHERE clinic_id = ? AND phone = ?")
  .get(clinic.id, patient) as { n: number }).n;

test("a reschedule onto a taken time is answered as taken, never handed to the team", async () => {
  const before = mine();
  const out = await say("عايز أغير الميعاد لبكرة الساعة 7 المغرب");
  assert.match(out.reply, /محجوز/, `a taken time was not answered as taken: ${out.reply}`);
  assert.match(out.reply, /أقرب مواعيد فاضية/, out.reply);
  assert.doesNotMatch(out.reply, /فريق العيادة|هيرد عليك|وصلتني رسالتك/, "the patient was deflected to the team");
  const after = mine();
  assert.equal(after?.id, before?.id);
  assert.equal(after?.start_at, "2026-12-21T19:40:00", "the booking moved on a taken time");
  assert.equal(count(), 1);
});

test("a reschedule onto a shut hour says the clinic is shut, and nothing moves", async () => {
  const before = mine();
  const out = await say("عايز أغير الميعاد لبكرة الساعة 3 العصر");
  assert.match(out.reply, /مش فاتحة|مقفولة/, `a shut hour was not answered as shut: ${out.reply}`);
  assert.doesNotMatch(out.reply, /فريق العيادة|هيرد عليك/);
  assert.equal(mine()?.start_at, before?.start_at);
  assert.equal(count(), 1);
});

test("a reschedule to a free time asks once, then moves the same row", async () => {
  const before = mine();
  const ask = await say("عايز أغير الميعاد لبكرة الساعة 6");
  assert.match(ask.reply, /أحوّل موعدك/, `no move read-back: ${ask.reply}`);
  assert.ok(ask.pendingBooking?.rescheduleOf, "the move was not held for confirmation");
  assert.equal(mine()?.start_at, before?.start_at, "the row moved before the patient confirmed");
  const history = [
    { role: "user" as const, content: "عايز أغير الميعاد لبكرة الساعة 6" },
    { role: "assistant" as const, content: ask.reply },
  ];
  const done = await runModelFirstTurn(clinic, patient, "أيوه", history,
    { pendingBooking: ask.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  const after = mine();
  assert.equal(after?.id, before?.id, "a move wrote a different row");
  assert.equal(after?.start_at, "2026-12-21T18:00:00");
  assert.equal(count(), 1);
});

test("«الأسبوع الجاي» gets the working hours and one day question, never a list of days", async () => {
  const out = await say("عايز أحجز الأسبوع الجاي");
  assert.match(out.reply, /تحب أنهي يوم/, `no day question: ${out.reply}`);
  assert.match(out.reply, /العيادة فاتحة|مواعيد العمل|بنشتغل/, `the hours are missing: ${out.reply}`);
  assert.doesNotMatch(out.reply, /أقرب مواعيد/, `a slot list was printed: ${out.reply}`);
  assert.doesNotMatch(out.reply, /السبت:|الأحد:|الاثنين:/, `days were listed: ${out.reply}`);
});

test("the week's hours name each group of days with its own hours", async () => {
  const { createClinic: make } = await import("../src/db/clinic.js");
  const saturdayDiffers: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu"]) saturdayDiffers[day] = [["10:00", "14:00"], ["17:00", "21:00"]];
  saturdayDiffers.sat = [["11:00", "15:00"]];
  saturdayDiffers.fri = [];
  const mixed = make({ name: "عيادة السبت", address: "شارع 4", phone: "+201000000941", working_hours: saturdayDiffers,
    slot_minutes: 20, tz: "Africa/Cairo", doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }] } as never) as Clinic;
  const mixedOut = await runModelFirstTurn(mixed, "201001730010", "عايز أحجز الأسبوع الجاي", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  // Saturday carries its own hours and is never folded into the week's range.
  assert.match(mixedOut.reply, /من الأحد للخميس، من 10 الصبح لـ 2 العصر/, mixedOut.reply);
  assert.match(mixedOut.reply, /السبت من 11 الصبح لـ 3 العصر/, mixedOut.reply);
  assert.doesNotMatch(mixedOut.reply, /من الأحد للسبت/, "Saturday was folded into the week's hours");
  assert.match(mixedOut.reply, /مقفولة يوم الجمعة/, mixedOut.reply);

  const sameEveryDay: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "sat"]) sameEveryDay[day] = [["10:00", "14:00"], ["17:00", "21:00"]];
  sameEveryDay.fri = [];
  const uniform = make({ name: "عيادة واحدة", address: "شارع 5", phone: "+201000000942", working_hours: sameEveryDay,
    slot_minutes: 20, tz: "Africa/Cairo", doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }] } as never) as Clinic;
  const uniformOut = await runModelFirstTurn(uniform, "201001730011", "عايز أحجز الأسبوع الجاي", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(uniformOut.reply, /كل يوم ما عدا الجمعة، من 10 الصبح لـ 2 العصر/, uniformOut.reply);
  assert.doesNotMatch(uniformOut.reply, /السبت/, `a single day was listed for a uniform week: ${uniformOut.reply}`);
});

test("her exact sequence: move to a shut hour, name a free time, confirm - one row, moved", async () => {
  const before = mine();
  const shut = await say("عايزة أغيّر ميعادي لبكرة الساعة 3 العصر");
  assert.match(shut.reply, /مش فاتحة/, shut.reply);
  assert.ok(shut.pendingBooking?.rescheduleOf, "the shut answer dropped the move");
  const history = [
    { role: "user" as const, content: "عايزة أغيّر ميعادي لبكرة الساعة 3 العصر" },
    { role: "assistant" as const, content: shut.reply },
  ];
  const free = await runModelFirstTurn(clinic, patient, "خليها بكرة الساعة 6 مساءً", history,
    { pendingBooking: shut.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  // After the shut answer the engine asks once whether to move the held booking or book a second
  // one; the move is what she wants, and only then does the row move.
  assert.match(free.reply, /أحوّل موعدك/, `a free time after a shut answer started a new booking: ${free.reply}`);
  assert.doesNotMatch(free.reply, /عندك حجز/, `a move in flight was asked about again: ${free.reply}`);
  assert.doesNotMatch(free.reply, /الحجز باسم مين/);
  const history2 = [...history, { role: "user" as const, content: "خليها بكرة الساعة 6 مساءً" },
    { role: "assistant" as const, content: free.reply }];
  const done = await runModelFirstTurn(clinic, patient, "أيوه", history2,
    { pendingBooking: free.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  assert.equal(mine()?.id, before?.id, "a second row was written");
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
  assert.equal(count(), 1, "the phone ended up with two appointments");
});

test("the same after a taken answer: the move survives and the row is moved", async () => {
  const before = mine();
  const taken = await say("عايز أغير الميعاد لبكرة الساعة 7 المغرب");
  assert.match(taken.reply, /محجوز/, taken.reply);
  assert.ok(taken.pendingBooking?.rescheduleOf, "the taken answer dropped the move");
  const history = [
    { role: "user" as const, content: "عايز أغير الميعاد لبكرة الساعة 7 المغرب" },
    { role: "assistant" as const, content: taken.reply },
  ];
  const free = await runModelFirstTurn(clinic, patient, "طيب بكرة الساعة 6", history,
    { pendingBooking: taken.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(free.reply, /أحوّل موعدك|أنهي ميعاد/, free.reply);
  assert.doesNotMatch(free.reply, /عندك حجز/, `a move in flight was asked about again: ${free.reply}`);
  const done = await runModelFirstTurn(clinic, patient, "أيوه",
    [...history, { role: "user" as const, content: "طيب بكرة الساعة 6" }, { role: "assistant" as const, content: free.reply }],
    { pendingBooking: free.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  assert.equal(mine()?.id, before?.id);
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
  assert.equal(count(), 1);
});

test("a patient with no booking still gets a normal new booking", async () => {
  const fresh = "201001730099";
  const ask = await runModelFirstTurn(clinic, fresh, "عايز أحجز بكرة الساعة 6", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.ok(ask.pendingBooking, "no booking was started for a patient without one");
  const done = await runModelFirstTurn(clinic, fresh, "اسمي أحمد حسن",
    [{ role: "user" as const, content: "عايز أحجز بكرة الساعة 6" }, { role: "assistant" as const, content: ask.reply }],
    { pendingBooking: ask.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  const confirmed = await runModelFirstTurn(clinic, fresh, "أيوه",
    [{ role: "user" as const, content: "عايز أحجز بكرة الساعة 6" }, { role: "assistant" as const, content: ask.reply },
     { role: "user" as const, content: "اسمي أحمد حسن" }, { role: "assistant" as const, content: done.reply }],
    { pendingBooking: done.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(confirmed.reply, /تم الحجز/, confirmed.reply);
  assert.equal(getActiveAppointmentByPhone(fresh, clinic.id)?.start_at, "2026-12-21T18:00:00");
});

test("the shut answer names the day once", async () => {
  const out = await say("عايز أغير الميعاد لبكرة الساعة 3 العصر");
  assert.match(out.reply, /مش فاتحة/, out.reply);
  assert.doesNotMatch(out.reply, /يوم بكرة/, `the day was said twice: ${out.reply}`);
});

test("a patient who already holds a booking cannot end up with a second one", async () => {
  const before = mine();
  // No reschedule verb: this is a plain booking request from a phone that already holds one.
  const ask = await runModelFirstTurn(clinic, patient, "عايز أحجز بكرة الساعة 6", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  const named = await runModelFirstTurn(clinic, patient, "اسمي سعيد فؤاد",
    [{ role: "user" as const, content: "عايز أحجز بكرة الساعة 6" }, { role: "assistant" as const, content: ask.reply }],
    { pendingBooking: ask.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(ask.reply, /عندك حجز/, `no existing-booking question: ${ask.reply}`);
  const confirmed = await runModelFirstTurn(clinic, patient, "غيّره",
    [{ role: "user" as const, content: "عايز أحجز بكرة الساعة 6" }, { role: "assistant" as const, content: ask.reply }],
    { pendingBooking: ask.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.equal(count(), 1, `the phone ended up with ${count()} appointments: ${confirmed.reply}`);
  assert.equal(mine()?.id, before?.id, "a second row was written for the same phone");
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
});

test("the move-or-second question comes before any read-back or name", async () => {
  const out = await say("عايز أحجز بكرة الساعة 6");
  assert.match(out.reply, /عندك حجز/, `no existing-booking question: ${out.reply}`);
  assert.match(out.reply, /تحب أغيّره/, out.reply);
  assert.match(out.reply, /ولا أحجزلك ميعاد تاني/, out.reply);
  assert.doesNotMatch(out.reply, /الحجز باسم مين|تحب أحجز باسم/, "a read-back came before the question");
  assert.equal(mine()?.start_at, "2026-12-21T19:40:00", "the row changed before the patient answered");
  assert.equal(count(), 1);
});

test("«غيّره» moves the row, «ميعاد تاني» books a second one, and the verbs match", async () => {
  const held = mine();
  const q = await say("عايز أحجز بكرة الساعة 6");
  const history = [{ role: "user" as const, content: "عايز أحجز بكرة الساعة 6" }, { role: "assistant" as const, content: q.reply }];
  const moved = await runModelFirstTurn(clinic, patient, "غيّره", history,
    { pendingBooking: q.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(moved.reply, /تم تغيير الموعد/, moved.reply);
  assert.doesNotMatch(moved.reply, /تم الحجز/, "a move was reported as a new booking");
  assert.equal(mine()?.id, held?.id);
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
  assert.equal(count(), 1);

  // Now a second appointment on another day.
  const q2 = await say("عايز أحجز الأحد الساعة 12");
  const history2 = [{ role: "user" as const, content: "عايز أحجز الأحد الساعة 12" }, { role: "assistant" as const, content: q2.reply }];
  const second = await runModelFirstTurn(clinic, patient, "ميعاد تاني", history2,
    { pendingBooking: q2.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(second.reply, /تم الحجز/, second.reply);
  assert.doesNotMatch(second.reply, /تم تغيير الموعد/, "a new booking was reported as a move");
  assert.equal(count(), 2, "the second appointment was not written");
});

test("a phone with no booking sees no question at all", async () => {
  const fresh = "201001730098";
  const out = await runModelFirstTurn(clinic, fresh, "عايز أحجز بكرة الساعة 6", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.doesNotMatch(out.reply, /عندك حجز/, out.reply);
  assert.match(out.reply, /فاضي|الحجز باسم/, out.reply);
});

test("a week-level hours question answers with the grouped week, no date, 12-hour", async () => {
  for (const phrasing of ["العيادة فاتحة إمتى في الأسبوع؟", "إيه مواعيد العمل عندكم؟", "بتفتحوا إمتى؟"]) {
    const out = await say(phrasing);
    assert.match(out.reply, /العيادة فاتحة (?:من|كل يوم)/, `${phrasing} -> ${out.reply}`);
    assert.doesNotMatch(out.reply, /تحب أنهي يوم|تحب أحجز/, `a booking nudge on an hours answer: ${out.reply}`);
    assert.doesNotMatch(out.reply, /\d{4}/, `a date was printed: ${out.reply}`);
    assert.doesNotMatch(out.reply, /\d{1,2}:\d{2}/, `24-hour time was printed: ${out.reply}`);
    assert.doesNotMatch(out.reply, /ساعات العمل يوم/, `the old hours sentence came back: ${out.reply}`);
  }
});

test("«أيوه» resolves the move-or-second question as a move, once", async () => {
  const held = mine();
  const q = await say("عايز أحجز بكرة الساعة 6");
  assert.match(q.reply, /عندك حجز/, q.reply);
  const history = [{ role: "user" as const, content: "عايز أحجز بكرة الساعة 6" }, { role: "assistant" as const, content: q.reply }];
  const done = await runModelFirstTurn(clinic, patient, "أيوه", history,
    { pendingBooking: q.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.doesNotMatch(done.reply, /عندك حجز/, `the question looped: ${done.reply}`);
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  assert.equal(mine()?.id, held?.id);
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
  assert.equal(count(), 1);
});

test("a patient who asked to change his appointment is never asked move-or-second", async () => {
  const shut = await say("عايزة أغيّر ميعادي لبكرة الساعة 3 العصر");
  assert.match(shut.reply, /مش فاتحة/, shut.reply);
  const history = [{ role: "user" as const, content: "عايزة أغيّر ميعادي لبكرة الساعة 3 العصر" }, { role: "assistant" as const, content: shut.reply }];
  const free = await runModelFirstTurn(clinic, patient, "خليها بكرة الساعة 6 مساءً", history,
    { pendingBooking: shut.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.doesNotMatch(free.reply, /عندك حجز/, `a move intent was asked move-or-second: ${free.reply}`);
  assert.match(free.reply, /أحوّل موعدك/, free.reply);
  const done = await runModelFirstTurn(clinic, patient, "أيوه",
    [...history, { role: "user" as const, content: "خليها بكرة الساعة 6 مساءً" }, { role: "assistant" as const, content: free.reply }],
    { pendingBooking: free.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  assert.equal(count(), 1);
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
});

test("«أيوه» after a list of offered times asks which one, then the named time moves the row", async () => {
  const held = mine();
  const taken = await say("عايز أغير الميعاد لبكرة الساعة 7 المغرب");
  assert.match(taken.reply, /محجوز/, taken.reply);
  const history = [{ role: "user" as const, content: "عايز أغير الميعاد لبكرة الساعة 7 المغرب" }, { role: "assistant" as const, content: taken.reply }];
  const yes = await runModelFirstTurn(clinic, patient, "أيوه", history,
    { pendingBooking: taken.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(yes.reply, /أنهي ميعاد/, `a bare yes picked a slot: ${yes.reply}`);
  assert.doesNotMatch(yes.reply, /أحوّل موعدك .*7:00/, `the confirmation used the taken slot: ${yes.reply}`);
  assert.equal(mine()?.start_at, held?.start_at, "the row moved on a bare yes");
  const history2 = [...history, { role: "user" as const, content: "أيوه" }, { role: "assistant" as const, content: yes.reply }];
  const pick = await runModelFirstTurn(clinic, patient, "بكرة الساعة 6", history2,
    { pendingBooking: yes.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(pick.reply, /أحوّل موعدك/, pick.reply);
  const done = await runModelFirstTurn(clinic, patient, "أيوه",
    [...history2, { role: "user" as const, content: "بكرة الساعة 6" }, { role: "assistant" as const, content: pick.reply }],
    { pendingBooking: pick.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  assert.equal(count(), 1);
  assert.equal(mine()?.start_at, "2026-12-21T18:00:00");
});

test("a stored confirmation cannot survive the slot being taken meanwhile", async () => {
  const held = mine();
  const ask = await say("عايز أغير الميعاد لبكرة الساعة 6");
  assert.match(ask.reply, /أحوّل موعدك/, ask.reply);
  // Another patient takes 18:00 before she confirms.
  createAppointment({ clinic_id: clinic.id, phone: "201001730003", name: "طارق",
    start_at: "2026-12-21T18:00:00", end_at: "2026-12-21T18:20:00", doctor_name: "د. كريم", status: "confirmed" } as never);
  const history = [{ role: "user" as const, content: "عايز أغير الميعاد لبكرة الساعة 6" }, { role: "assistant" as const, content: ask.reply }];
  const done = await runModelFirstTurn(clinic, patient, "أيوه", history,
    { pendingBooking: ask.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.doesNotMatch(done.reply, /تم تغيير الموعد/, `a confirmation was built for a taken slot: ${done.reply}`);
  assert.match(done.reply, /محجوز/, done.reply);
  assert.equal(mine()?.start_at, held?.start_at, "the row moved onto a taken slot");
});

test("a bare hour resolves against the clinic's own windows, minutes or not", async () => {
  // Clinic open 10-14 and 17-21. No ص/م marker anywhere in these messages.
  const fresh = (n: string) => `2010017301${n}`;
  const bookAt = async (n: string, text: string) => {
    const ask = await runModelFirstTurn(clinic, fresh(n), text, [],
      { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
    return ask.reply;
  };
  // 5:00, 5:20 and 5:40 are the evening window; none of them may be read as the morning.
  for (const [n, text] of [["01", "عايز أحجز بكرة الساعة 5"], ["02", "عايز أحجز بكرة الساعة 5:20"],
    ["03", "عايز أحجز بكرة الساعة 5:40"]] as const) {
    const reply = await bookAt(n, text);
    assert.doesNotMatch(reply, /مش فاتحة|مقفولة/, `${text} -> ${reply}`);
    assert.match(reply, /(?:5:00|5:20|5:40) م/, `${text} -> ${reply}`);
    assert.doesNotMatch(reply, /(?:5:00|5:20|5:40) ص/, `${text} -> ${reply}`);
  }
  // 11 is the morning window, 12 stays noon.
  assert.match(await bookAt("04", "عايز أحجز بكرة الساعة 11"), /11:00 ص/);
  assert.match(await bookAt("05", "عايز أحجز بكرة الساعة 12"), /12:00 م/);
});

test("a digits-only message does not flip the conversation's language", async () => {
  const held = mine();
  // Arabic conversation: a taken answer, then a bare «5:20» as her choice.
  const taken = await say("عايز أغير الميعاد لبكرة الساعة 7 المغرب");
  const history = [{ role: "user" as const, content: "عايز أغير الميعاد لبكرة الساعة 7 المغرب" }, { role: "assistant" as const, content: taken.reply }];
  const pick = await runModelFirstTurn(clinic, patient, "5:20", history,
    { pendingBooking: taken.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(pick.reply, /أحوّل موعدك/, `a digits-only reply left Arabic: ${pick.reply}`);
  assert.doesNotMatch(pick.reply, /Move your appointment|reply "Yes"/, `English template in an Arabic thread: ${pick.reply}`);
  assert.match(pick.reply, /«أيوه»/, `the prompt is not the Arabic one: ${pick.reply}`);
  const history2 = [...history, { role: "user" as const, content: "5:20" }, { role: "assistant" as const, content: pick.reply }];
  const done = await runModelFirstTurn(clinic, patient, "أيوه", history2,
    { pendingBooking: pick.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(done.reply, /تم تغيير الموعد/, done.reply);
  assert.equal(mine()?.start_at, "2026-12-21T17:20:00");
  assert.equal(held?.id, mine()?.id);
});

test("a patient who writes a full English sentence gets English from then on", async () => {
  const english = await runModelFirstTurn(clinic, patient, "I want to change my appointment to tomorrow at 6 pm", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(english.reply, /[A-Za-z]{4,}/, `English was not honoured: ${english.reply}`);
  // The clinic's own doctor name stays as recorded; the sentence around it must be English.
  assert.doesNotMatch(english.reply, /أحوّل|تحب|أنهي|الحجز باسم/, `an Arabic template in an English turn: ${english.reply}`);
  // A bare time after it stays English.
  const history = [{ role: "user" as const, content: "I want to change my appointment to tomorrow at 6 pm" },
    { role: "assistant" as const, content: english.reply }];
  const pick = await runModelFirstTurn(clinic, patient, "5:20", history,
    { pendingBooking: english.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(pick.reply, /[A-Za-z]{4,}/, `the bare time flipped back to Arabic: ${pick.reply}`);
});

test("the request sentence never lands in the name field", async () => {
  for (const [n, opener] of [["01", "I want to book a consultation tomorrow at 5 pm"],
    ["02", "Can I book a consultation tomorrow at 7:20 pm?"]] as const) {
    const phone = `2010017302${n}`;
    const ask = await runModelFirstTurn(clinic, phone, opener, [],
      { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
    assert.doesNotMatch(ask.reply, /Should I book for (?:I|Can|My|The)\b/, `the sentence became a name: ${ask.reply}`);
    const history = [{ role: "user" as const, content: opener }, { role: "assistant" as const, content: ask.reply }];
    const named = await runModelFirstTurn(clinic, phone, "My name is Sara", history,
      { pendingBooking: ask.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
    assert.match(named.reply, /Sara/, `the correction was not taken: ${named.reply}`);
    const history2 = [...history, { role: "user" as const, content: "My name is Sara" },
      { role: "assistant" as const, content: named.reply }];
    const done = await runModelFirstTurn(clinic, phone, "Yes", history2,
      { pendingBooking: named.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
    assert.match(done.reply, /Booked|تم الحجز/, `nothing was booked: ${done.reply}`);
    const row = getActiveAppointmentByPhone(phone, clinic.id);
    assert.equal(row?.name, "Sara", `the row carries ${row?.name}`);
    assert.equal((getDbInstance().prepare("SELECT COUNT(*) AS n FROM appointment WHERE clinic_id = ? AND phone = ?")
      .get(clinic.id, phone) as { n: number }).n, 1);
  }
});

test("a price question mid-flow answers in the conversation's language", async () => {
  const { createClinic: makeClinic } = await import("../src/db/clinic.js");
  const bilingual = makeClinic({ name: "عيادة ثنائية", address: "شارع 6", phone: "+201000000951", working_hours: hours,
    slot_minutes: 20, tz: "Africa/Cairo", doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف تجريبي", price: 100, name_en: "Consultation" }],
    price_list: [{ service: "كشف تجريبي", service_en: "Consultation", price: 100, currency: "EGP" }] } as never) as Clinic;
  const english = await runModelFirstTurn(bilingual, "201001730301", "I want to book a consultation tomorrow at 5 pm", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  const history = [{ role: "user" as const, content: "I want to book a consultation tomorrow at 5 pm" },
    { role: "assistant" as const, content: english.reply }];
  const price = await runModelFirstTurn(bilingual, "201001730301", "How much is the consultation?", history,
    { pendingBooking: english.pendingBooking, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.match(price.reply, /Consultation/, `the label did not follow the language: ${price.reply}`);
  assert.match(price.reply, /EGP/, price.reply);
  assert.doesNotMatch(price.reply, /كشف|جنيه/, `Arabic leaked into an English price answer: ${price.reply}`);
});

test("a booking writes its reminders with the booking, not on the next boot", async () => {
  const { reconcileMissingReminders } = await import("../src/db/reminder.js");
  const { runClinicTool } = await import("../src/modelTools.js");
  const phone = "201001730401";
  const outcome = runClinicTool("book_appointment", { day: "2026-12-26", time: "13:20", name: "سعيد فؤاد" },
    { clinicId: clinic.id, phone, turnId: "reminder-turn" }) as { ok?: boolean; appointment_id?: string };
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  const rows = getDbInstance().prepare("SELECT scheduled_for FROM reminder WHERE appointment_id = ?").all(outcome.appointment_id) as Array<{ scheduled_for: string }>;
  assert.equal(rows.length, clinic.reminder_leads.length, `a booking wrote ${rows.length} reminders`);
  assert.ok(rows.length > 0, "a booking wrote no reminders");
  // A booking made inside the 24-hour window keeps only the reminder that is still ahead of it
  // (2026-12-25, parent: a reminder 24 hours before a slot booked 19 hours ahead tells the patient
  // nothing). Pinned here so the behaviour is deliberate rather than an accident of the clock.
  setEngineNow(new Date("2026-12-25T20:00:00Z")); // 22:00 Cairo, the slot is 15 hours away
  const late = runClinicTool("book_appointment", { day: "2026-12-26", time: "13:40", name: "سعيد فؤاد" },
    { clinicId: clinic.id, phone: "201001730402", turnId: "reminder-late" }) as { ok?: boolean; appointment_id?: string };
  assert.equal(late.ok, true, JSON.stringify(late));
  const lateRows = getDbInstance().prepare("SELECT scheduled_for FROM reminder WHERE appointment_id = ?").all(late.appointment_id) as Array<{ scheduled_for: string }>;
  assert.equal(lateRows.length, 1, `a booking inside the 24h window wrote ${lateRows.length} reminders`);
  setEngineNow(new Date("2026-12-20T08:00:00Z"));
  // The boot reconcile is a repair, not the writer: on a clean state it finds nothing to restore.
  assert.equal(reconcileMissingReminders(), 0, "the reconcile had work to do on a clean booking");
});

test("the media notice is one language and claims nothing the bot cannot see", async () => {
  const { mediaReviewNotice } = await import("../src/server.js");
  const arabic = mediaReviewNotice("image");
  assert.equal(arabic.split("\n\n").length, 1, `two paragraphs in one reply: ${arabic}`);
  assert.doesNotMatch(arabic, /[A-Za-z]{4,}/, `an English sentence in an Arabic notice: ${arabic}`);
  assert.doesNotMatch(arabic, /وصلتني/, `the bot claims it received the picture: ${arabic}`);
  assert.match(arabic, /فريق العيادة/, arabic);
  const english = mediaReviewNotice("document", "en");
  assert.doesNotMatch(english, /[\u0600-\u06FF]/, `Arabic in an English notice: ${english}`);
});


test("a cancel reply matches the row: cancelled says cancelled, and it never asks for a name", async () => {
  const { createAppointment: makeAppt } = await import("../src/db/appointment.js");
  const phone = "201001730501";
  makeAppt({ clinic_id: clinic.id, phone, name: "منى عبد الله", start_at: "2026-12-27T12:00:00",
    end_at: "2026-12-27T12:20:00", doctor_name: "د. كريم", status: "confirmed" } as never);
  const cancelling = async () => ({ content: "تمام.", toolCalls: [{ id: "c1", name: "cancel_appointment",
    args: JSON.stringify({ appointment_id: getActiveAppointmentByPhone(phone, clinic.id)?.id }) }] });
  const out = await runModelFirstTurn(clinic, phone, "عايز ألغي الحجز", [],
    { callModelImpl: cancelling as never });
  assert.equal(out.cancelled, true, "the turn did not report the cancel");
  assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null, "the row was not cancelled");
  assert.match(out.reply, /تم إلغاء الحجز/, `the reply does not say it was cancelled: ${out.reply}`);
  assert.doesNotMatch(out.reply, /اسم حضرتك|باسم مين|what name|whose name/i, `a cancel asked for a name: ${out.reply}`);
  assert.doesNotMatch(out.reply, /حدث خطأ مؤقت|try again|حاول تاني/, `the failure line after a successful cancel: ${out.reply}`);
  // A cancel with nothing to cancel says so, and still says nothing else.
  const none = await runModelFirstTurn(clinic, "201001730599", "عايز ألغي الحجز", [],
    { callModelImpl: cancelling as never });
  assert.equal(none.cancelled, false);
  assert.doesNotMatch(none.reply, /تم إلغاء الحجز/, `a failed cancel claimed success: ${none.reply}`);
  assert.doesNotMatch(none.reply, /اسم حضرتك|باسم مين|whose name/i, none.reply);
});

test("a bare «عايز أحجز» starts a booking, and nothing with a day, time or name reaches that route", async () => {
  const bare = await say("عايز أحجز");
  assert.doesNotMatch(bare.reply, /مش عايز أقول حاجة مش متأكد/, bare.reply);
  assert.match(bare.reply, /تحب أنهي يوم/, `no day question: ${bare.reply}`);
  assert.match(bare.reply, /العيادة فاتحة|مواعيد العمل/, bare.reply);
  // A day and a time still goes through the normal booking route, not this one.
  const dated = await say("عايز أحجز بكرة الساعة 6");
  assert.doesNotMatch(dated.reply, /تحب أنهي يوم/, `a dated request hit the bare route: ${dated.reply}`);
  assert.match(dated.reply, /6:00 م|أحوّل|عندك حجز/, dated.reply);
});

test("a closed-day redirect is engine-rendered, carries the doctor, and asks for the name once", async () => {
  // Friday is shut at this clinic; «tomorrow» on a Thursday is the closed Friday.
  setEngineNow(new Date("2026-12-24T08:00:00Z")); // Thursday
  const phone = "201001730601";
  const ask = await runModelFirstTurn(clinic, phone, "I want to book a consultation tomorrow at 5 pm", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.doesNotMatch(ask.reply, /on tomorrow|closed on tomorrow/i, `doubled day: ${ask.reply}`);
  // English keeps the weekday, in brackets: "closed tomorrow (Friday)", never "closed tomorrow Friday"
  // (2026-12-24, live). This is the sentence the English path must render from the engine.
  assert.match(ask.reply, /closed tomorrow \(Friday\)/i, `English closed day: ${ask.reply}`);
  assert.doesNotMatch(ask.reply, /tomorrow Friday/i, `doubled day: ${ask.reply}`);
  assert.doesNotMatch(ask.reply, /no specific doctor/, `a single-doctor clinic offered no doctor: ${ask.reply}`);
  assert.match(ask.reply, /Saturday|السبت/, ask.reply);
  const arabic = await runModelFirstTurn(clinic, "201001730602", "عايز أحجز بكرة الساعة 5", [],
    { callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
  assert.doesNotMatch(arabic.reply, /يوم بكرة/, `doubled day: ${arabic.reply}`);
  assert.match(arabic.reply, /مقفولة/, arabic.reply);
  // The booking that follows carries the clinic's only doctor.
  const { runClinicTool } = await import("../src/modelTools.js");
  const booked = runClinicTool("book_appointment", { day: "2026-12-26", time: "17:00", name: "Sara" },
    { clinicId: clinic.id, phone, turnId: "closed-day" }) as { ok?: boolean; appointment_id?: string; doctor?: string | null };
  assert.equal(booked.ok, true, JSON.stringify(booked));
  assert.equal(booked.doctor, "د. كريم", `the booking lost the doctor: ${JSON.stringify(booked)}`);
  assert.equal(getActiveAppointmentByPhone(phone, clinic.id)?.doctor_name, "د. كريم");
});


test("a closed-day redirect holds the slot it offers, so a name and a bare yes book it in either language", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z")); // Thursday; Friday is shut
  const run = async (phone: string, texts: string[]) => {
    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    const replies: string[] = [];
    let pending: unknown = undefined;
    let last: { reply: string; pendingBooking?: unknown; appointmentId?: string | null } | null = null;
    for (const text of texts) {
      last = await runModelFirstTurn(clinic, phone, text, history,
        { pendingBooking: pending as never, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
      history.push({ role: "user", content: text }, { role: "assistant", content: last.reply });
      replies.push(last.reply);
      pending = last.pendingBooking;
    }
    return { replies, last: last! };
  };
  const en = await run("201001730711", ["I want to book a consultation tomorrow at 5 pm", "My name is Sara", "Yes"]);
  assert.match(en.replies[0], /closed tomorrow \(Friday\)/i, en.replies[0]);
  assert.match(en.replies[1], /Sara/, `the confirmation does not name the patient: ${en.replies[1]}`);
  assert.match(en.replies[1], /د\. كريم/, `the confirmation does not name the doctor: ${en.replies[1]}`);
  assert.doesNotMatch(en.replies[1], /no specific doctor/i, en.replies[1]);
  assert.equal(en.last.appointmentId ? "booked" : "not booked", "booked", `the bare yes did not book: ${en.replies[2]}`);
  assert.match(en.replies[2], /booked/i, `the receipt: ${en.replies[2]}`);
  assert.match(en.replies[2], /د\. كريم/, `the receipt does not name the doctor: ${en.replies[2]}`);
  assert.equal(getActiveAppointmentByPhone("201001730711", clinic.id)?.doctor_name, "د. كريم");

  const ar = await run("201001730712", ["عايز أحجز بكرة الساعة 6", "اسمي سارة", "أيوه"]);
  assert.match(ar.replies[0], /مقفولة/, ar.replies[0]);
  assert.match(ar.replies[1], /سارة/, `the confirmation does not name the patient: ${ar.replies[1]}`);
  assert.match(ar.replies[1], /د\. كريم/, `the confirmation does not name the doctor: ${ar.replies[1]}`);
  assert.equal(ar.last.appointmentId ? "booked" : "not booked", "booked", `the bare yes did not book: ${ar.replies[2]}`);
  assert.match(ar.replies[2], /تم|اتحجز/, `the receipt: ${ar.replies[2]}`);
  assert.match(ar.replies[2], /د\. كريم/, `the receipt does not name the doctor: ${ar.replies[2]}`);
});

test("after a closed-day redirect, the day and time the patient names are the request", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z")); // Thursday; Friday is shut
  const run = async (phone: string, texts: string[]) => {
    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    const replies: string[] = [];
    let pending: unknown = undefined;
    let last: { reply: string; pendingBooking?: unknown; appointmentId?: string | null } | null = null;
    for (const text of texts) {
      last = await runModelFirstTurn(clinic, phone, text, history,
        { pendingBooking: pending as never, callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never });
      history.push({ role: "user", content: text }, { role: "assistant", content: last.reply });
      replies.push(last.reply);
      pending = last.pendingBooking;
    }
    return { replies, last: last! };
  };
  const en = await run("201001730721", ["I want to book tomorrow at 5 pm", "Saturday at 6:20 pm", "My name is Sara", "Yes"]);
  assert.match(en.replies[0], /closed tomorrow \(Friday\)/i, en.replies[0]);
  assert.match(en.replies[1], /6:20/, `the read-back dropped the patient's time: ${en.replies[1]}`);
  assert.doesNotMatch(en.replies[1], /5:00/, `the read-back used the window's opening: ${en.replies[1]}`);
  assert.match(en.replies[2], /6:20/, `the confirmation dropped the patient's time: ${en.replies[2]}`);
  const enRow = getActiveAppointmentByPhone("201001730721", clinic.id);
  assert.equal(String(enRow?.start_at).slice(11, 16), "18:20", `the booking landed at ${enRow?.start_at}`);

  const ar = await run("201001730722", ["عايز أحجز بكرة الساعة 5", "السبت الساعة 7:20 مساءً", "اسمي سارة", "أيوه"]);
  assert.match(ar.replies[1], /7:20/, `the read-back dropped the patient's time: ${ar.replies[1]}`);
  assert.doesNotMatch(ar.replies[1], /5:00/, `the read-back used the window's opening: ${ar.replies[1]}`);
  const arRow = getActiveAppointmentByPhone("201001730722", clinic.id);
  assert.equal(String(arRow?.start_at).slice(11, 16), "19:20", `the booking landed at ${arRow?.start_at}`);
});

test("a reassuring sentence about a child is not answered with a price question", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z"));
  const en = await runModelFirstTurn(clinic, "201001730731", "my son fell last week and he's fine now", [],
    { callModelImpl: (async () => ({ content: "Glad he's better. If you'd like a check-up, I can book one.", toolCalls: [] })) as never });
  assert.doesNotMatch(en.reply, /which service would you like the price/i, `a price question: ${en.reply}`);
  assert.match(en.reply, /Glad he's better/i, `the model's answer was replaced: ${en.reply}`);
  const ar = await runModelFirstTurn(clinic, "201001730732", "ابني اتعور الأسبوع اللي فات وبقى أحسن", [],
    { callModelImpl: (async () => ({ content: "الحمد لله إنه بقى أحسن. لو حابب نتطمن عليه، أقدر أحجزلك كشف.", toolCalls: [] })) as never });
  assert.doesNotMatch(ar.reply, /سعر أنهي خدمة/, `a price question: ${ar.reply}`);
});

test("a price answer needs price intent in the patient's message", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z"));
  // The race the live box hit: on some runs the price answer took the turn on a warm sentence. Forced
  // here - the model calls the profile tool (whose result carries the prices) and drafts a price line.
  const warmEn = await runModelFirstTurn(clinic, "201001730741", "my son fell last week and he's fine now", [], {
    callModelImpl: (async () => ({
      content: "Glad he's better. If you'd like a check-up it's 300 EGP, and I can book one.",
      toolCalls: [{ id: "p1", name: "get_clinic_profile", args: "{}" }],
    })) as never,
  });
  assert.doesNotMatch(warmEn.reply, /which service would you like the price|price/i, `a price answer took the turn: ${warmEn.reply}`);
  assert.match(warmEn.reply, /Glad he's better/, `the model's warm answer was dropped: ${warmEn.reply}`);
  assert.match(warmEn.reply, /300/, `the model's own sentence was cut: ${warmEn.reply}`);

  const warmAr = await runModelFirstTurn(clinic, "201001730742", "ابني اتعور الأسبوع اللي فات وبقى أحسن", [], {
    callModelImpl: (async () => ({
      content: "الحمد لله إنه بقى أحسن. لو حابب نتطمن عليه، الكشف بـ 300 جنيه وأقدر أحجزلك.",
      toolCalls: [{ id: "p2", name: "get_clinic_profile", args: "{}" }],
    })) as never,
  });
  assert.doesNotMatch(warmAr.reply, /سعر أنهي خدمة/, `a price answer took the turn: ${warmAr.reply}`);
  assert.match(warmAr.reply, /الحمد لله/, `the model's warm answer was dropped: ${warmAr.reply}`);
  assert.match(warmAr.reply, /300/, `the model's own sentence was cut: ${warmAr.reply}`);

  // The failing shape itself: the model drafts the price question on a warm sentence.
  const template = await runModelFirstTurn(clinic, "201001730744", "my son fell last week and he's fine now", [], {
    callModelImpl: (async () => ({ content: "Which service would you like the price for?", toolCalls: [] })) as never,
  });
  assert.doesNotMatch(template.reply, /price/i, `the price question went out: ${template.reply}`);
  const templateAr = await runModelFirstTurn(clinic, "201001730745", "ابني اتعور الأسبوع اللي فات وبقى أحسن", [], {
    callModelImpl: (async () => ({ content: "تحب تعرف سعر أنهي خدمة؟", toolCalls: [] })) as never,
  });
  assert.doesNotMatch(templateAr.reply, /سعر أنهي خدمة/, `the price question went out: ${templateAr.reply}`);

  // The same shape with price intent still answers with the price.
  const asked = await runModelFirstTurn(clinic, "201001730743", "الكشف بكام؟", [], {
    callModelImpl: (async () => ({ content: "الكشف بـ 300 جنيه.", toolCalls: [] })) as never,
  });
  assert.match(asked.reply, /300/, `a price question got no price: ${asked.reply}`);
});

test("a reply in the wrong language is re-asked once, then answered by the engine in the right one", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z"));
  // English conversation, Arabic draft - the live case, five of five.
  let calls = 0;
  const stubborn = await runModelFirstTurn(clinic, "201001730751", "my son fell last week and he's fine now", [], {
    callModelImpl: (async () => { calls += 1; return { content: "الحمد لله إنه بقى أحسن. تحب أحجزلك كشف؟", toolCalls: [] }; }) as never,
  });
  assert.doesNotMatch(stubborn.reply, /[\u0600-\u06FF]/u, `an English patient got Arabic: ${stubborn.reply}`);
  assert.equal(calls, 2, `the reply was not re-asked once (calls: ${calls})`);
  assert.ok(stubborn.stripped.includes("language_mismatch"), JSON.stringify(stubborn.stripped));

  // Arabic conversation, English draft.
  const arabicPatient = await runModelFirstTurn(clinic, "201001730752", "ابني اتعور الأسبوع اللي فات وبقى أحسن", [], {
    callModelImpl: (async () => ({ content: "Glad he's better. Shall I book a check-up?", toolCalls: [] })) as never,
  });
  assert.match(arabicPatient.reply, /[\u0600-\u06FF]/u, `an Arabic patient got English: ${arabicPatient.reply}`);

  // A model that corrects itself on the re-ask is kept as it wrote it.
  let attempts = 0;
  const corrected = await runModelFirstTurn(clinic, "201001730753", "my son fell last week and he's fine now", [], {
    callModelImpl: (async () => {
      attempts += 1;
      return { content: attempts === 1 ? "الحمد لله إنه بقى أحسن." : "Glad he's better - shall I book a check-up?", toolCalls: [] };
    }) as never,
  });
  assert.match(corrected.reply, /Glad he's better/, `the corrected reply was not used: ${corrected.reply}`);
  assert.ok(!corrected.stripped.includes("language_mismatch"));
});

test("a patient closing the conversation gets a closing line, and a price answer uses the English name", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z"));
  // The model's own draft here is what the live box replaced with "shall I check the available times".
  const en = await runModelFirstTurn(clinic, "201001730761", "thanks, that's all for now", [], {
    callModelImpl: (async () => ({ content: "Sorry, I don't want to tell you something I'm not sure of. Shall I check the available times for you?", toolCalls: [] })) as never,
  });
  assert.doesNotMatch(en.reply, /available times|price/i, `a closing turn offered times: ${en.reply}`);
  assert.match(en.reply, /welcome|take care/i, `no closing line: ${en.reply}`);
  const ar = await runModelFirstTurn(clinic, "201001730762", "شكراً، كده تمام", [], {
    callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never,
  });
  assert.doesNotMatch(ar.reply, /مواعيد متاحة|سعر/, `a closing turn offered times: ${ar.reply}`);
  assert.match(ar.reply, /تحت أمرك|العفو/, `no closing line: ${ar.reply}`);
});

test("an English price answer uses the clinic's English service name", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z"));
  const { createClinic: create } = await import("../src/db/clinic.js");
  const named = create({
    name: "عيادة الاسمين", address: "شارع 4", phone: "+201000000941", working_hours: hours,
    slot_minutes: 20, tz: "Africa/Cairo", doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف تجريبي", price: 100, name_en: "Trial consultation" }],
    price_list: [{ service: "كشف تجريبي", price: 100, currency: "EGP", service_en: "Trial consultation" }],
  } as never);
  const en = await runModelFirstTurn(named, "201001730771", "how much is the consultation?", [], {
    callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never,
  });
  assert.match(en.reply, /Trial consultation/, `the English name was not used: ${en.reply}`);
  assert.doesNotMatch(en.reply, /كشف تجريبي/, `the Arabic name went out in English: ${en.reply}`);
});

test("a real hold still asks for the name it needs", async () => {
  setEngineNow(new Date("2026-12-24T08:00:00Z"));
  // The no-hold side of this rule lives at the engine's last gate, so it is tested through the HTTP
  // route (round62); this is the half that must keep working - a hold with a slot asks the name.
  const held = await runModelFirstTurn(clinic, "201001730783", "عايز أحجز السبت الساعة 6", [], {
    callModelImpl: (async () => ({ content: "", toolCalls: [] })) as never,
  });
  assert.match(held.reply, /اسمك|اسم حضرتك|باسم/, `a real hold did not ask for the name: ${held.reply}`);
});
