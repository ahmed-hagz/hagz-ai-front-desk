import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autoResumeMinutes,
  isTransientEscalate,
  shouldAutoResume,
  transientReply,
} from "../src/handoff.js";

test("a provider failure is recognised as transient, a patient request is not", () => {
  assert.equal(isTransientEscalate("فشل فني مؤقت"), true);
  assert.equal(isTransientEscalate("system fallback"), true);
  assert.equal(isTransientEscalate("طلب موظف بشري"), false);
  assert.equal(isTransientEscalate("حالة طوارئ"), false);
  assert.equal(isTransientEscalate(null), false);
});

test("auto-resume defaults to 120 minutes and 0 disables it", () => {
  assert.equal(autoResumeMinutes({} as NodeJS.ProcessEnv), 120);
  assert.equal(autoResumeMinutes({ HANDOFF_AUTO_RESUME_MINUTES: "0" } as NodeJS.ProcessEnv), 0);
  assert.equal(autoResumeMinutes({ HANDOFF_AUTO_RESUME_MINUTES: "45" } as NodeJS.ProcessEnv), 45);
  assert.equal(autoResumeMinutes({ HANDOFF_AUTO_RESUME_MINUTES: "nonsense" } as NodeJS.ProcessEnv), 120);
});

test("a patient returning after the idle window gets the bot back", () => {
  const now = new Date("2026-12-08T22:00:00Z");
  assert.equal(shouldAutoResume("2026-12-08T19:00:00Z", now, 120), true);
  assert.equal(shouldAutoResume("2026-12-08T21:30:00Z", now, 120), false);
  assert.equal(shouldAutoResume("2026-12-08T19:00:00Z", now, 0), false);
  assert.equal(shouldAutoResume(null, now, 120), false);
  assert.equal(shouldAutoResume("not-a-date", now, 120), false);
});

test("a model failure is a calm handoff, never a glitch line or a resend request", () => {
  // 2026-12-12: in a live clinic the patient must not read «حصل تعطل», must not be told to send the
  // message again, and must be promised the thing the engine actually does (a staff notification).
  const ar = transientReply("ar");
  assert.match(ar, /فريق العيادة/);
  assert.match(ar, /هيرد عليك هنا/);
  assert.equal(/تعطل|خطأ|مشكلة|ابعت رسالتك تاني|تاني/.test(ar), false, "no technical wording, no resend");
  const en = transientReply("en");
  assert.match(en, /clinic team/);
  assert.match(en, /back to you here/);
  assert.equal(/glitch|error|try again|send that again|sorry/i.test(en), false, "no technical wording, no resend");
});
