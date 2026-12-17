/**
 * "Contact the clinic" must not come back (2026-12-14).
 *
 * The bot IS the clinic's number, so telling a patient to contact the clinic is telling them to
 * contact the bot. This escaped live in a shape the phrase list could not see — the verb and the
 * noun were separated by an adverb — so the rule now decides structurally: a verb of contacting
 * anywhere in the reply, plus the clinic as the thing to contact.
 *
 * The controls matter as much as the catches: the engine's own handoff lines name the clinic and
 * must never be rewritten.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { refersToClinicPhone, sendsPatientToContactTheClinic } from "../src/unpricedService.js";

const DEAD_ENDS = [
  // The exact sentence that reached a patient live, 2026-12-14.
  "يرجى التواصل مباشرة مع العيادة للحصول على التفاصيل.",
  "من فضلك كلم العيادة عشان تعرف التفاصيل.",
  "الأفضل إنك تتواصل مع فريق العيادة.",
  "تقدر تسأل الاستقبال على التفاصيل.",
  "اتصل بالعيادة وهم هيعرفوك.",
  "كلمنا على رقم العيادة.",
  "Please contact the clinic directly for more details.",
  "You can call the front desk to find out.",
  "Reach out to the clinic and they will tell you.",
  "Give the clinic a call about that.",
  "Message us and we will check.",
];

const CONTROLS = [
  // The engine's own handoff: it names the clinic but tells the patient the team will reply HERE.
  "بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا.",
  "معلش، الحاجة دي محتاجة حد من فريق العيادة يرد عليك فيها، فهوصّلها لهم وهما هيرجعوا لك هنا. ولو تحب أحجزلك موعد في أقرب وقت متاح، قولي وأنا أظبطه.",
  "هوصّل ملاحظتك للإدارة وهما هيرجعوا لك هنا.",
  "تحب أحجزلك أقرب ميعاد متاح؟",
  "بنعالج حساسية الأسنان في الكشف، تحب أحجزلك؟",
  "That one needs someone from the clinic team to answer, so I am passing it to them and they will reply to you here.",
  "We handle dental issues including sensitive teeth. Would you like me to book you a checkup?",
];

for (const reply of DEAD_ENDS) {
  test(`a dead end is caught: ${reply.slice(0, 42)}`, () => {
    assert.equal(sendsPatientToContactTheClinic(reply), true, reply);
    assert.equal(refersToClinicPhone(reply, "+201000000123"), true, reply);
  });
}

for (const reply of CONTROLS) {
  test(`the engine's own words are left alone: ${reply.slice(0, 42)}`, () => {
    assert.equal(sendsPatientToContactTheClinic(reply), false, reply);
    assert.equal(refersToClinicPhone(reply, "+201000000123"), false, reply);
  });
}

test("the clinic's own number in a reply is still a dead end", () => {
  assert.equal(refersToClinicPhone("كلمنا على 01000000123", "+201000000123"), true);
});

/**
 * The other half of the same live turn (2026-12-14): the model's own replacement sentence said the
 * information was missing and stopped there — «المعلومة دي مش متاحة عندي، هبعث سؤالك.» — with no staff
 * next step and no offer. That is a dead end even though it never says "contact the clinic".
 */
test("an information dead end is caught even without the words the old pattern knew", async () => {
  const { isBareInformationDeadEnd } = await import("../src/unpricedService.js");
  assert.equal(isBareInformationDeadEnd("المعلومة دي مش متاحة عندي، هبعث سؤالك."), true);
  assert.equal(isBareInformationDeadEnd("معلش، التفاصيل دي مش مسجلة عندي."), true);
  assert.equal(isBareInformationDeadEnd("I do not have that information."), true);
  // Controls: a slot that is taken is not an information dead end, and the handoff line is not one.
  assert.equal(isBareInformationDeadEnd("الموعد ده مش متاح، تحب أقرب ميعاد تاني؟"), false);
  assert.equal(isBareInformationDeadEnd("بعتّ سؤالك لفريق العيادة عشان يردوا عليك هنا."), false);
});
