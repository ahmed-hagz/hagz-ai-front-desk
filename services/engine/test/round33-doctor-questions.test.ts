/**
 * A question about the doctor is not a patient naming a doctor the clinic does not have
 * (2026-12-12).
 *
 * The named-doctor branch took every word after «دكتور» as a surname, so «هو الدكتور ده اسمه
 * ايه؟» — the message Ahmed sent as a voice note — was answered «مفيش عندنا دكتور بالاسم ده».
 * Asking whether the doctor is good, when he works, what he charges, or whether he is in today
 * all got the same sentence: 20 of 23 question forms on a single-doctor clinic, 8 of 18 on a
 * two-doctor clinic, plus 3 English ones. The protection that matters is kept: a patient who
 * names a doctor the clinic does not have is still told so and is never booked with someone else.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  missingSpecialtyMention,
  namesConfiguredSpecialty,
  onlyDoctorMismatch,
  unknownDoctorMention,
} from "../src/server.js";
import type { Clinic } from "../src/db/clinic.js";

const single = {
  id: 1,
  name: "عيادة النور للأسنان",
  address: "١٢ شارع الجمهورية",
  phone: "+20841234567",
  slug: "nour",
  status: "active",
  plan: null,
  working_hours: {},
  slot_minutes: 20,
  tz: "Africa/Cairo",
  reminder_leads: [],
  services: [],
  price_list: [],
  holidays: [],
  breaks: [],
  min_lead_minutes: 0,
  booking_horizon_days: 30,
  doctors: [{ name: "د. سامي عبد الله", specialty: "أسنان" }],
} as unknown as Clinic;

const multi = {
  ...single,
  id: 2,
  doctors: [
    { name: "د. سامي عبد الله", specialty: "أسنان" },
    { name: "د. منى فؤاد", specialty: "جلدية" },
  ],
} as unknown as Clinic;

/** Questions about the doctor, as patients actually type them. */
const QUESTIONS = [
  "هو الدكتور ده اسمه ايه؟",
  "الدكتور ده اسمه ايه",
  "الدكتور ده كويس؟",
  "الدكتور ده شاطر؟",
  "الدكتور ده عنده خبرة؟",
  "الدكتور ده متخصص في ايه؟",
  "الدكتور ده بيكشف اطفال؟",
  "الدكتور ده موجود النهاردة؟",
  "الدكتور ده بيشتغل امتى؟",
  "هو الدكتور ده هو اللي هيكشف؟",
  "الدكتور ده مصري؟",
  "الدكتور ده ليه عيادة تانية؟",
  "عندكم دكتور تاني؟",
  "عايز اعرف الدكتور اللي هكشف عنده",
  "الدكتور اللي هكشف عنده اسمه ايه",
  "انتوا عندكم دكتور شاطر؟",
  "دكتور ده مين؟",
  "الدكتور ده بيكشف بكام؟",
  "هو الدكتور سامي موجود؟",
  "عايز دكتور كويس",
  "فيه دكتور تاني في العيادة؟",
  "الدكتور ده عنده عيادة في القاهرة؟",
  "في دكتور شاطر في الاسنان؟",
  "what's the doctor's name?",
  "is the doctor good?",
  "is dr sami available today?",
  "which doctor will I see?",
  "do you have another doctor?",
];

test("a question about the doctor is never answered as a name the clinic does not have", () => {
  for (const clinic of [single, multi]) {
    for (const msg of QUESTIONS) {
      assert.equal(onlyDoctorMismatch(clinic, msg), null, `only-doctor branch fired on: ${msg}`);
      assert.equal(unknownDoctorMention(clinic, msg), null, `unknown-doctor branch fired on: ${msg}`);
    }
  }
});

test("a doctor the clinic has is recognised by first name", () => {
  assert.equal(onlyDoctorMismatch(single, "هو الدكتور سامي موجود؟"), null);
  assert.equal(unknownDoctorMention(multi, "عايز أحجز مع د. سامي"), null);
  assert.equal(onlyDoctorMismatch(single, "الدكتور سامي عبد الله موجود النهاردة؟"), null);
});

test("a doctor the clinic does not have is still refused", () => {
  assert.equal(onlyDoctorMismatch(single, "عايز أحجز مع د. أحمد الشناوي"), "د. سامي عبد الله");
  assert.equal(onlyDoctorMismatch(single, "احجزلي عند دكتورة هالة"), "د. سامي عبد الله");
  assert.equal(unknownDoctorMention(multi, "عايز دكتور محمود عبد العزيز"), "عايز دكتور محمود عبد العزيز");
  assert.equal(onlyDoctorMismatch(single, "عايز دكتور محمود عبد العزيز"), "د. سامي عبد الله");
});

test("a specialty question mark does not deny a specialty the clinic has", () => {
  assert.equal(namesConfiguredSpecialty(multi, "جلدية؟"), true);
  assert.equal(unknownDoctorMention(multi, "في دكتور جلدية؟"), null);
  assert.equal(onlyDoctorMismatch(single, "في دكتور اسنان؟"), null);
  // A specialty nobody here covers still gets the specialty sentence, not "no such name".
  assert.equal(missingSpecialtyMention(multi, "عايز دكتور عيون"), "عيون");
  assert.equal(missingSpecialtyMention(single, "عايز دكتور تخصص مخ واعصاب"), "مخ واعصاب");
});
