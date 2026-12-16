/**
 * A template message is the only thing Meta accepts outside the 24-hour window (2026-12-16).
 *
 * Before this, a reminder to a patient who had not written in a day was refused at the gate and the
 * row said refused: the reminder never arrived, and the clinic blamed the patient for not showing up.
 * The gate now has two cases instead of one dead end, and the template is behind a flag until the
 * wording is approved by Meta.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOutboundGate } from "../src/outboundWindow.js";
import { cloudTemplateRequest } from "../src/cloudApi.js";

const clinic = 1;
const to = "201000000098";
const cloudRoute = { scope: "cloud:12345", clinic, transport: "cloud" as const };
const browserRoute = { scope: "browser:fixture", clinic, transport: "browser" as const };
const spec = { name: "appointment_reminder_ar", language: "ar", values: ["منى", "عيادة النور", "الأحد ١٥ أغسطس ٢٠٢٦", "١٠:٠٠ صباحاً"] };

const withFlag = async <T>(value: string | undefined, run: () => Promise<T>): Promise<T> => {
  const before = process.env.WHATSAPP_TEMPLATES;
  if (value === undefined) delete process.env.WHATSAPP_TEMPLATES;
  else process.env.WHATSAPP_TEMPLATES = value;
  try { return await run(); } finally {
    if (before === undefined) delete process.env.WHATSAPP_TEMPLATES;
    else process.env.WHATSAPP_TEMPLATES = before;
  }
};

test("a template with no approval flag is refused, as it was before", async () => {
  const sent: unknown[] = [];
  const gate = createOutboundGate(":memory:", Date.now, async (_route, _to, text, template) => { sent.push({ text, template }); });
  gate.remember(cloudRoute, to, Date.now());
  const result = await withFlag(undefined, () => gate.deliver({ clinic, route: cloudRoute, recipient: to, path: "reminder", text: "", template: spec }));
  assert.deepEqual(result, { ok: false, reason: "outbound_templates_disabled" });
  assert.equal(sent.length, 0);
  gate.close();
});

test("a patient who has not written in 24 hours gets a template send attempted, not a refusal", async () => {
  const sent: Array<{ template?: unknown; text: string }> = [];
  const gate = createOutboundGate(":memory:", Date.now, async (_route, _to, text, template) => { sent.push({ text, template }); });
  // No remember() at all: this patient has never written, which is the case that used to be refused.
  const result = await withFlag("1", () => gate.deliver({ clinic, route: cloudRoute, recipient: to, path: "reminder", text: "", template: spec }));
  assert.deepEqual(result, { ok: true, target: to });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].template, spec);
  gate.close();
});

test("a template without a name or language is no_template_configured, not a dead end", async () => {
  const gate = createOutboundGate(":memory:", Date.now, async () => {});
  const result = await withFlag("1", () => gate.deliver({ clinic, route: cloudRoute, recipient: to, path: "reminder", text: "", template: { name: "", language: "", values: [] } }));
  assert.deepEqual(result, { ok: false, reason: "no_template_configured" });
  gate.close();
});

test("a template cannot go out on the browser transport", async () => {
  const gate = createOutboundGate(":memory:", Date.now, async () => {});
  gate.remember(browserRoute, to, Date.now());
  const result = await withFlag("1", () => gate.deliver({ clinic, route: browserRoute, recipient: to, path: "reminder", text: "", template: spec }));
  assert.deepEqual(result, { ok: false, reason: "template_requires_cloud" });
  gate.close();
});

test("the Cloud request carries the template name, language and one parameter per variable", () => {
  const { url, init } = cloudTemplateRequest({ phoneNumberId: "123", to: "+201000000098", accessToken: "t", name: spec.name, language: spec.language, values: spec.values });
  assert.match(url, /\/messages$/);
  const body = JSON.parse(String(init.body));
  assert.equal(body.type, "template");
  assert.equal(body.to, "201000000098");
  assert.equal(body.template.name, spec.name);
  assert.equal(body.template.language.code, "ar");
  assert.deepEqual(body.template.components[0].parameters.map((p: { text: string }) => p.text), spec.values);
});
