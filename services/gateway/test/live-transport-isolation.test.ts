import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGatewayClient } from "../src/whatsapp.js";
import { sendCloudText } from "../src/cloudApi.js";
import { isFixtureRecipient } from "../src/liveTransportPolicy.js";
import { createOutboundGate } from "../src/outboundWindow.js";

test("Node test workers cannot construct browser transport or call Cloud even with development configuration", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hagz-live-construction-"));
  const nodeEnv = process.env.NODE_ENV;
  const nodeTest = process.env.NODE_TEST_CONTEXT;
  const original = globalThis.fetch;
  let networkCalls = 0;
  try {
    process.env.NODE_ENV = "development";
    delete process.env.NODE_TEST_CONTEXT;
    globalThis.fetch = (async () => { networkCalls++; throw Error("unexpected network"); }) as typeof fetch;
    assert.throws(() => createGatewayClient(dir, { onStatus() {}, onMessage() {} }), /unavailable in automated tests/);
    assert.deepEqual(readdirSync(dir), [], "no browser profile initialized");
    await assert.rejects(sendCloudText({ phoneNumberId:"123",to:"+12025550142",text:"must stay local",accessToken:"fake" }), /unavailable in automated tests/);
    assert.equal(networkCalls, 0);
  } finally {
    globalThis.fetch = original;
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
    if (nodeTest === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = nodeTest;
    rmSync(dir,{recursive:true,force:true});
  }
});

test("fixture phones are refused even with proof and an exact LID cannot authorize a phone", async () => {
  const calls: string[] = [];
  const gate = createOutboundGate(":memory:", Date.now, async (_route,to) => { calls.push(to); }, isFixtureRecipient);
  const route = {clinic:1,scope:"browser:fixture",transport:"browser" as const};
  const send = (recipient: string) => gate.deliver({clinic:1,route,recipient,path:"reminder",text:"fixture only"});
  const lid = "12025550142@lid";
  try {
    for (const recipient of ["201000009002", "+20 10 00009002", "01000009002", "201000009002@c.us", "201000009002@s.whatsapp.net", "201000000021", "201000009900"]) {
      assert.equal(isFixtureRecipient(recipient),true,recipient);
      gate.remember(route,"201000009002@c.us",Date.now());
      assert.deepEqual(await send(recipient), {ok:false,reason:"fixture_recipient"});
    }
    assert.deepEqual(await send(lid), {ok:false,reason:"no_prior_inbound"});
    assert.deepEqual(await send("@example"), {ok:false,reason:"no_prior_inbound"});
    gate.remember(route,lid,Date.now());
    assert.deepEqual(await send("12025550142"), {ok:false,reason:"no_prior_inbound"});
    assert.deepEqual(await send(lid), {ok:true,target:lid});
    assert.deepEqual(calls,[lid]);
  } finally { gate.close(); }
});
