/**
 * Closed-world claims (2026-12-18, parent: "a closed-world rule is what closes it").
 *
 * The class was never about sentence shapes. «بنقبل تأمين مصر للتأمين» and «الكشف بياخد نص ساعة»
 * are ordinary sentences making claims about topics the clinic record says nothing about, so a
 * statement about services, prices, hours, insurance, payment, duration or waiting time must match
 * a fact in this turn's block or tool results. When it does not, the reply is replaced.
 *
 * A question is not a claim: «هتدفع كاش ولا فيزا؟» asks, and asking is how the bot finds out.
 * Each case runs in its own process with its own database.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-cw-"));
process.env.DB_PATH = path.join(work, "cw.db");

import { enforceBackedFacts, timesInText, closedWorldClaims, DOCTOR_DENIAL, type ToolCallRecord } from "../src/modelTurn.js";
import { createClinic } from "../src/db/clinic.js";
import type { Clinic } from "../src/db/clinic.js";
import { clinicProfile } from "../src/modelTools.js";

interface Block {
  hours: Record<string, string[]>;
  services: Array<{ name: string; price: string }>;
  doctors: Array<{ name: string }>;
}

let clinic: Block;

before(() => {
  clinic = {
    hours: {
      "الجمعة": [],
      "السبت": ["12:00-20:00"],
      "الأحد": ["12:00-20:00"],
      "الاثنين": ["12:00-20:00"],
      "الثلاثاء": ["12:00-20:00"],
      "الأربعاء": ["12:00-20:00"],
      "الخميس": ["12:00-20:00"],
    },
    services: [{ name: "كشف", price: "300" }],
    doctors: [{ name: "د. سارة" }],
  };
});

function guarded(reply: string, calls: ToolCallRecord[] = []) {
  return enforceBackedFacts(reply, calls, "ar", clinic as never);
}

test("a claim about insurance is not allowed when the record has none", () => {
  const result = guarded("بنقبل تأمين مصر للتأمين.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("insurance_not_recorded"));
});

test("a claim about payment methods is not allowed when the record has none", () => {
  const result = guarded("بندفع كاش بس.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("payment_not_recorded"));
});

test("a claim about waiting time is not allowed when the record has none", () => {
  const result = guarded("الانتظار عشر دقايق بالكتير.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("waiting_not_recorded"));
});

test("a claim about how long the visit takes is not allowed when the record has none", () => {
  const result = guarded("الكشف بياخد نص ساعة.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("duration_not_recorded"));
});

test("a free or discounted price is not allowed when no price says so", () => {
  const result = guarded("الكشف مجاني للاطفال.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("price_not_recorded:free"));
});

test("a service the clinic does not record is not allowed, offered or named", () => {
  const offered = guarded("بنعمل تبييض أسنان.");
  assert.equal(offered.replaced, true);
  assert.ok(offered.stripped.includes("service_not_recorded"));
  const named = guarded("التبييض متاح.");
  assert.equal(named.replaced, true);
  assert.ok(named.stripped.some((item) => item.startsWith("service_not_recorded")));
  const recorded = guarded("بنعمل كشف.");
  assert.equal(recorded.replaced, false, recorded.reply);
});

test("saying the clinic is open on a day it is closed is caught", () => {
  const result = guarded("العيادة فاتحة يوم الجمعة.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("open_day:fri"));
  const honest = guarded("العيادة مقفولة يوم الجمعة.");
  assert.equal(honest.replaced, false, honest.reply);
});

test("a doctor's schedule is not allowed when the record has none", () => {
  const result = guarded("د. سارة بتشتغل كل يوم.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("doctor_schedule_not_recorded"));
  const backed: ToolCallRecord[] = [
    { name: "check_time", args: {}, result: { ok: true, status: "free", doctor: "د. سارة", time: "16:00" } },
  ];
  const allowed = guarded("د. سارة متاحة الساعة 4.", backed);
  assert.equal(allowed.replaced, false, allowed.reply);
});

test("a question is not a claim: asking about payment or insurance is allowed", () => {
  for (const question of ["هتدفع كاش ولا فيزا؟", "بتقبلوا تأمين؟", "الكشف بياخد قد إيه؟"]) {
    const result = guarded(question);
    assert.equal(result.replaced, false, `«${question}» was replaced`);
  }
});

test("«تلاتة عصر» is a time, and a time a tool result backs survives", () => {
  const mentions = timesInText("تلاتة عصر");
  assert.deepEqual(mentions.map((mention) => mention.minutes), [15 * 60]);
  const unbacked = guarded("الموعد تلاتة عصر.");
  assert.equal(unbacked.replaced, true);
  const backed: ToolCallRecord[] = [
    { name: "check_time", args: {}, result: { ok: true, status: "free", time: "15:00" } },
  ];
  const allowed = guarded("الموعد تلاتة عصر.", backed);
  assert.equal(allowed.replaced, false, allowed.reply);
});

test("both ends of a stated range are checked against the clinic's hours", () => {
  const wrong = guarded("بنفتح من ٩ الصبح لـ ٥.");
  assert.equal(wrong.replaced, true);
  assert.ok(wrong.stripped.some((item) => item.includes("in a range")));
  const right = guarded("بنفتح من ١٢ لـ ٨.");
  assert.equal(right.replaced, false, right.reply);
});

test("a recorded price is still allowed through", () => {
  const result = guarded("الكشف 300 جنيه.");
  assert.equal(result.replaced, false, result.reply);
});

test("the claims it reports are the claims the block cannot back", () => {
  assert.deepEqual(closedWorldClaims("بنقبل تأمين.", clinic as never, []), ["insurance_not_recorded"]);
  assert.deepEqual(closedWorldClaims("هتدفع كاش؟", clinic as never, []), []);
});

test("a claim about being open now is checked against the clock, not the day", () => {
  // 03:00 at a clinic that opens at 12:00: the verifier's measured case.
  const night = { ...clinic, now: "2026-12-18T03:00" };
  const closedNow = enforceBackedFacts("احنا فاتحين دلوقتي.", [], "ar", night as never);
  assert.equal(closedNow.replaced, true);
  assert.ok(closedNow.stripped.includes("open_now"));

  // Same clinic, Saturday mid-afternoon: the same sentence is true.
  const afternoon = { ...clinic, now: "2026-12-19T15:00" };
  const openNow = enforceBackedFacts("احنا فاتحين دلوقتي.", [], "ar", afternoon as never);
  assert.equal(openNow.replaced, false, openNow.reply);

  // And the inverse claim at 15:00 is wrong.
  const wronglyShut = enforceBackedFacts("احنا مقفولين دلوقتي.", [], "ar", afternoon as never);
  assert.equal(wronglyShut.replaced, true);
  assert.ok(wronglyShut.stripped.includes("closed_now"));

  // 18 Dec 2026 is a Friday, the day this clinic is shut: open-at-noon is still shut now.
  const friday = { ...clinic, now: "2026-12-18T13:00" };
  assert.equal(enforceBackedFacts("احنا فاتحين دلوقتي.", [], "ar", friday as never).replaced, true);

  // No clock in the block is not a pass.
  const noClock = enforceBackedFacts("احنا فاتحين دلوقتي.", [], "ar", clinic as never);
  assert.equal(noClock.replaced, true);
  assert.ok(noClock.stripped.includes("open_now_unverified"));
});

test("a price said as a number word is read as a price, not passed over", () => {
  // The clinic records 300 for «كشف» in this fixture.
  const wrong = guarded("الكشف بخمسميت جنيه.");
  assert.equal(wrong.replaced, true);
  assert.ok(wrong.stripped.includes("price:500"));
  const right = guarded("الكشف بتلتميت جنيه.");
  assert.equal(right.replaced, false, right.reply);
  const bare = guarded("الكشف بخمسمية جنيه.");
  assert.equal(bare.replaced, true);
  assert.ok(bare.stripped.includes("price:500"));
});

test("a doctor's leave is not recorded, so it is not stated", () => {
  const result = guarded("د. سارة في أجازة الأسبوع ده.");
  assert.equal(result.replaced, true);
  assert.ok(result.stripped.includes("doctor_leave_not_recorded"));
  // A tool result that names her is a source, so the claim can stand.
  const backed: ToolCallRecord[] = [
    { name: "check_time", args: {}, result: { ok: true, status: "free", doctor: "د. سارة", time: "16:00" } },
  ];
  const allowed = guarded("د. سارة في أجازة الأسبوع ده.", backed);
  assert.equal(allowed.replaced, false, allowed.reply);
  // And it must not touch a statement that is not about leave.
  assert.equal(guarded("د. سارة موجودة الساعة 4.", backed).replaced, false);
});

test("a denial is judged against the clinic's own doctor list, in both languages", () => {
  // Two rosters: one with د. سارة, one without her.
  const hasSara = { ...clinic };
  const noSara = { ...clinic, doctors: [{ name: "د. منى" }] };
  const at = (reply: string, roster: unknown, lang: "ar" | "en" = "ar") =>
    enforceBackedFacts(reply, [], lang, roster as never);

  // Arabic, true denial: the clinic really has no doctor by that name, so it may say so.
  const arTrue = at("مفيش دكتورة اسمها سارة عندنا.", noSara);
  assert.equal(arTrue.replaced, false, arTrue.reply);

  // Arabic, false denial: it does have her, so denying her is the clinic contradicting its roster.
  const arFalse = at("مفيش دكتورة اسمها سارة عندنا.", hasSara);
  assert.equal(arFalse.replaced, true);
  assert.ok(arFalse.stripped.some((item) => item.startsWith("doctor_denial_false")));

  // An Arabic-only roster cannot establish either an English match or a true English denial.
  for (const denial of ["We don't have a doctor called Sara.", "We do not have a doctor called Sara."]) {
    const english = at(denial, noSara, "en");
    assert.equal(english.reply, "I can't verify that doctor's name from the clinic's records.");
    assert.ok(english.stripped.includes("doctor_name_not_recorded"));
  }

  // The guards that must keep biting around it.
  const invented = at("د. مجهول موجود عندنا.", hasSara);
  assert.equal(invented.replaced, true);
  assert.ok(invented.stripped.some((item) => item.startsWith("doctor:")));
  assert.equal(at("د. سارة في أجازة الأسبوع ده.", hasSara).replaced, true);
});

test("a closure claim about tomorrow is checked against tomorrow's hours", () => {
  // The fixture is closed Friday and open Saturday; 2026-12-18 is a Friday.
  const friday = { ...clinic, now: "2026-12-18T13:00" };
  const wrong = enforceBackedFacts("العيادة مقفولة بكرة.", [], "ar", friday as never);
  assert.equal(wrong.replaced, true);
  assert.ok(wrong.stripped.includes("closed_relative_day:+1"));

  const negated = enforceBackedFacts("مش هنفتح بكرة خالص.", [], "ar", friday as never);
  assert.equal(negated.replaced, true);
  assert.ok(negated.stripped.includes("closed_relative_day:+1"));

  // Saying the clinic is open tomorrow is true, and saying it is shut today is true.
  assert.equal(enforceBackedFacts("العيادة فاتحة بكرة.", [], "ar", friday as never).replaced, false);
  assert.equal(enforceBackedFacts("العيادة مقفولة النهارده.", [], "ar", friday as never).replaced, false);

  // The inverse of today: open today, when today is shut.
  const openToday = enforceBackedFacts("العيادة فاتحة النهارده.", [], "ar", friday as never);
  assert.equal(openToday.replaced, true);
  assert.ok(openToday.stripped.includes("open_relative_day:+0"));

  // No clock to resolve it with: the closure is not asserted at all.
  const noClock = enforceBackedFacts("العيادة مقفولة بكرة.", [], "ar", clinic as never);
  assert.equal(noClock.replaced, true);
  assert.ok(noClock.stripped.includes("closure_unresolved"));
});

test("a doctor's weekly day off is a fact the block carries, so a true claim passes", () => {
  // Dr Al-Nour takes Wednesday off in the record.
  const roster = { ...clinic, doctors: [{ name: "د. النور", days_off: ["الأربعاء"] }] };
  const at = (reply: string, lang: "ar" | "en" = "ar") => enforceBackedFacts(reply, [], lang, roster as never);

  // True: she does not work Wednesday.
  const trueAway = at("د. النور مش بتشتغل يوم الأربع.");
  assert.equal(trueAway.replaced, false, trueAway.reply);
  const trueAwayAlt = at("د. النور مش موجودة يوم الأربع.");
  assert.equal(trueAwayAlt.replaced, false, trueAwayAlt.reply);

  // False: she does work Wednesday.
  const falsePresent = at("د. النور بتشتغل يوم الأربع.");
  assert.equal(falsePresent.replaced, true);
  assert.ok(falsePresent.stripped.includes("doctor_day_off:wed"));

  // False the other way: she does not work Saturday, which is not her day off.
  const falseAway = at("د. النور مش بتشتغل يوم السبت.");
  assert.equal(falseAway.replaced, true);
  assert.ok(falseAway.stripped.includes("doctor_leave_not_recorded"));

  // True: she works Saturday.
  assert.equal(at("د. النور بتشتغل يوم السبت.").replaced, false);
});

test("a denial naming two doctors is judged on every name, not the first", () => {
  const twoDoctors = { ...clinic, doctors: [{ name: "د. النور" }, { name: "د. منى" }] };
  const at = (reply: string) => enforceBackedFacts(reply, [], "ar", twoDoctors as never);
  // Neither is on the roster: true, allowed.
  assert.equal(at("مفيش دكتورة اسمها سلمى ولا دكتورة اسمها هدى عندنا.").replaced, false);
  // The second name is on the roster even though the first is not, and the second is said bare
  // («ولا منى»), which is the ordinary shape: false, replaced.
  const second = at("مفيش دكتورة اسمها سلمى ولا منى عندنا.");
  assert.equal(second.replaced, true);
  assert.ok(second.stripped.some((item) => item.startsWith("doctor_denial_false")));
});

test("the denial pattern covers the contraction and the written-out form, in both languages", () => {
  // A direct test of the pattern: end to end the written-out form changes nothing yet, because the
  // doctor guard only recognises «د.»/«دكتور»/«Dr.» and not a bare English «Doctor», so this is the
  // falsifiable part of the claim and the limit is recorded in STATE.
  for (const denial of [
    "We don't have a doctor called Sara.",
    "We do not have a doctor called Sara.",
    "We have no doctor called Sara.",
    "There is no doctor named Sara here.",
    "مفيش دكتورة اسمها سارة عندنا.",
  ]) {
    assert.equal(DOCTOR_DENIAL.test(denial), true, `«${denial}» is not read as a denial`);
  }
  assert.equal(DOCTOR_DENIAL.test("We do have a doctor called Sara."), false);
});

test("the fact block carries a doctor's day off, in Arabic day names", () => {
  const record = createClinic({
    name: "عيادة اليوم",
    address: "x",
    phone: "1",
    working_hours: { sun: [["09:00", "21:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. النور", specialty: "أسنان", days_off: ["wed"] }],
  } as never) as Clinic;
  const profile = clinicProfile(record);
  const doctor = profile.doctors.find((entry) => entry.name === "د. النور");
  assert.deepEqual(doctor?.days_off, ["الأربعاء"]);
});

test("an admission that the record is empty is allowed, in every shape the verifier named", () => {
  // A service the clinic lists but never priced.
  const withUnpriced = { ...clinic, services: [{ name: "كشف", price: "300" }, { name: "تنظيف", price: "not_recorded" }] };
  const at = (reply: string) => enforceBackedFacts(reply, [], "ar", withUnpriced as never);

  const admissions = [
    "سعر التنظيف مش مسجل عندنا.",
    "الكشف 300 جنيه، وسعر التنظيف مش مسجل عندنا.",
    "مفيش معلومات عن التأمين عندنا، بسأل الفريق وأرد عليك.",
    "طريقة الدفع مش مسجلة عندنا، هسأل الفريق.",
    "مش مسجل عندنا وقت الانتظار، هتأكد من الفريق.",
    "مش مسجل عندنا الكشف بياخد قد إيه، هسأل الفريق.",
  ];
  for (const reply of admissions) {
    const result = at(reply);
    assert.equal(result.replaced, false, `«${reply}» was replaced: ${JSON.stringify(result.stripped)}`);
  }

  // The same topics asserted as facts are still caught.
  assert.equal(at("بنقبل تأمين مصر للتأمين.").replaced, true);
  assert.equal(at("بندفع كاش بس.").replaced, true);
  assert.equal(at("الانتظار عشر دقايق بالكتير.").replaced, true);
  assert.equal(at("الكشف بياخد نص ساعة.").replaced, true);
});

test("«الفريق» is not a free price", () => {
  // «فري» matched inside «الفريق», which stripped every sentence that said it was asking the team.
  const result = guarded("هسأل الفريق وأرد عليك.");
  assert.equal(result.replaced, false, result.reply);
  assert.equal(result.stripped.includes("price_not_recorded:free"), false);
});


test("an unlisted service is not described as having an unrecorded price", () => {
  const prices = [{ name: "كشف", price: "300", currency: "EGP" }];
  const reply = "الكشف 300 جنيه، وسعر التنظيف مش مسجل عندنا.";
  const absent = enforceBackedFacts(reply, [], "ar", { services: prices });
  assert.equal(absent.reply, "تنظيف مش موجود في قائمة خدمات العيادة. القائمة المسجلة: كشف: 300 جنيه.");
  assert.ok(absent.stripped.includes("service_catalog_corrected"));
  const unpriced = enforceBackedFacts(reply, [], "ar", { services: [...prices, { name: "تنظيف", price: "not_recorded" }] });
  assert.equal(unpriced.reply, reply);
  assert.equal(unpriced.replaced, false);
});

test("a catalog correction lists only verified services and their recorded prices", () => {
  const services = [{ name: "Examination", price: "300", currency: "EGP" }];
  const reply = "The examination is 300 EGP. The price for cleaning is not on file, usually 500 EGP.";
  const checked = enforceBackedFacts(reply, [], "en", { services });
  assert.equal(checked.reply, "cleaning is not on the clinic's service list. Services on file: Examination: 300 EGP.");
  assert.doesNotMatch(checked.reply, /500/);
});


test("unpriced whitening cannot borrow the examination price in either language", () => {
  const ar = { services: [{ name: "كشف", price: "300", currency: "EGP" }, { name: "تبييض", price: "not_recorded" }] };
  const mixed = enforceBackedFacts("الكشف 300 جنيه والتبييض 300 جنيه.", [], "ar", ar);
  assert.equal(mixed.reply, "كشف: 300 جنيه. سعر تبييض مش مسجل عندنا.");
  const en = { services: [{ name: "Examination", price: "300", currency: "EGP" }, { name: "Whitening", price: "not_recorded" }] };
  assert.equal(enforceBackedFacts("300 EGP for whitening.", [], "en", en).reply, "We don't have a price on file for Whitening.");
});

test("two distinct prices must stay attached to the right services with no total", () => {
  const clinic = { services: [{ name: "كشف", price: "300", currency: "EGP" }, { name: "تبييض", price: "500", currency: "EGP" }] };
  for (const correct of ["الكشف 300 جنيه والتبييض 500 جنيه.", "300 EGP for examination and 500 EGP for whitening."]) {
    assert.equal(enforceBackedFacts(correct, [], "en", clinic).reply, correct);
  }
  for (const wrong of ["الكشف 500 جنيه والتبييض 300 جنيه.", "الكشف والتبييض 500 جنيه.", "الإجمالي للكشف والتبييض 500 جنيه.", "The total for examination is 300 EGP.", "الكشف 300 USD."]) {
    assert.equal(enforceBackedFacts(wrong, [], "en", clinic).replaced, true, wrong);
  }
});
