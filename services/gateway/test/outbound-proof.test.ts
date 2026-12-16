import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createOutboundGate } from "../src/outboundWindow.js";
import { createGatewayApp, handleInbound } from "../src/index.js";
import { signMetaBody } from "../src/cloudApi.js";
import { InboundFilter } from "../src/receiveFilter.js";

const identity = "201000000098";
const ref = {scope: "browser:fixture", clinic: 1, transport: "browser" as const};
const cloud = {scope: "cloud:12345", clinic: 1, transport: "cloud" as const};
const secret = "synthetic-test-only";

test("cold API, staff, scheduler, alerts, and templates are refused and audited on both transports", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "outbound-proof-"));
  const file = path.join(tmp,"proof.sqlite");
  const calls: string[] = [];
  let now = Date.now();
  const open = () => createOutboundGate(file, () => now, async (_route, to, text) => {calls.push(`${to}:${text}`);});
  let gate = open();
  try {
    for (const route of [ref,cloud]) for (const source of ["bot_reply","internal_api","staff","reminder","booking_alert","takeover_alert"] as const) {
      const result = await gate.deliver({clinic:1,route,recipient:identity,path:source,text:"cold"});
      assert.deepEqual(result,{ok:false,reason:"no_prior_inbound"});
    }
    assert.equal(calls.length,0);
    gate.remember(ref,`${identity}@c.us`,now);
    gate.remember(cloud,identity,now);
    gate.close(); gate = open();
    now += 30 * 60 * 60 * 1000;
    assert.equal((await gate.deliver({clinic:1,route:ref,recipient:`+${identity}`,path:"reminder",text:"booked"})).ok,true);
    assert.deepEqual(calls,[`${identity}@c.us:booked`]);
    assert.deepEqual(await gate.deliver({clinic:1,route:cloud,recipient:identity,path:"reminder",text:"booked"}), {ok:false,reason:"cloud_window_closed"});
    assert.deepEqual(await gate.deliver({clinic:1,route:cloud,recipient:identity,path:"reminder",text:"booked",template:true}), {ok:false,reason:"outbound_templates_disabled"});
    assert.equal((await gate.deliver({clinic:2,route:{...ref,clinic:2},recipient:identity,path:"staff",text:"other tenant"})).ok,false);
    assert.equal((await gate.deliver({clinic:1,route:{...ref,scope:"browser:different-account"},recipient:identity,path:"staff",text:"new pairing"})).ok,false);
    const db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare("select count(*) n from refused_send where clinic=1 and recipient=? and at_ms > 0").get(identity)?.n,15);
      assert.equal(db.prepare("select count(*) n from refused_send where clinic=2 and path='staff'").get()?.n,1);
    } finally { db.close(); }
  } finally { gate.close(); rmSync(tmp,{recursive:true,force:true}); }
});

test("browser proof expires at 30 days after last real inbound, not last outbound", async () => {
  const day = 86_400_000;
  const start = Date.now();
  let now = start;
  const calls: string[] = [];
  const gate = createOutboundGate(":memory:", () => now, async (_route, _to, text) => { calls.push(text); });
  const send = (text: string, source: "reminder" | "staff" = "reminder") => gate.deliver({clinic:1, route:ref, recipient:identity,path:source,text});
  try {
    assert.equal(gate.remember(ref, `${identity}@c.us`, start), true);
    now = start + 21 * day;
    assert.equal((await send("three weeks")).ok, true);
    now = start + 30 * day - 1;
    assert.equal((await send("last millisecond")).ok, true);
    now++;
    assert.deepEqual(await send("expired"), {ok:false, reason:"browser_proof_expired"});
    assert.deepEqual(await send("expired staff", "staff"), {ok:false, reason:"browser_proof_expired"});
    assert.equal(gate.remember(ref, `${identity}@c.us`, start), false, "stale inbound cannot renew proof");
    assert.deepEqual(calls, ["three weeks", "last millisecond"]);
    assert.equal(gate.remember(ref, `${identity}@c.us`, now), true);
    assert.equal((await send("new inbound")).ok, true);
  } finally { gate.close(); }
});

test("HTTP callers cannot supply or import inbound proof; accepted browser inbound and signed Meta inbound can", async () => {
  process.env.INTERNAL_API_TOKEN = secret;
  process.env.GATEWAY_CLINIC_ID = "1";
  process.env.META_APP_SECRET = secret;
  process.env.META_PHONE_NUMBER_ID = "12345";
  process.env.ENGINE_URL = "http://127.0.0.1:9";
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  const gate = createOutboundGate(":memory:",Date.now,async (route,to,text) => {calls.push(`${route.transport}:${to}:${text}`);});
  const app = createGatewayApp(() => null, async () => assert.fail("ungated"), undefined, undefined, gate, () => "fixture");
  const server = app.listen(0,"127.0.0.1");
  await once(server,"listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  globalThis.fetch = (async (url: string | URL | Request, opts?: RequestInit) => {
    if (String(url).includes("/internal/clinic/")) return Response.json({clinicId:1,name:"Fixture",tz:"Africa/Cairo"});
    if (String(url).endsWith("/internal/event")) return Response.json({reply:"scheduler test reply"});
    return originalFetch(url,opts);
  }) as typeof fetch;
  const post = (opts = {}) => originalFetch(base+"/internal/send", {method:"POST",headers:{"content-type":"application/json","x-internal-token":secret},body:JSON.stringify({clinicId:1,phone:identity,text:"API send",priorInbound:true,...opts})});
  try {
    assert.equal((await post()).status,403);
    const clock = Date.now(); const filter = new InboundFilter(() => clock); filter.beginPairing(clock - 10_000);
    await handleInbound({from:`${identity}@c.us`,chatId:"201000000000@c.us",fromMe:false,type:"chat",body:"Hi",timestamp:Math.floor(clock/1000)},
      filter, async (to,text) => {await gate.deliver({clinic:1,route:ref,recipient:to,path:"bot_reply",text});},
      msg => gate.remember(ref,msg.from,msg.timestamp! * 1000));
    assert.equal((await post({path:"reminder"})).status,200);
    process.env.WHATSAPP_TRANSPORT = "cloud";
    assert.equal((await post({template:{name:"anything"}})).status,403);
    const body = JSON.stringify({object:"whatsapp_business_account",entry:[{id:"1",changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{display_phone_number:"12345",phone_number_id:"12345"},messages:[{from:identity,id:"message",type:"text",timestamp:String(Math.floor(Date.now()/1000)),text:{body:"Hi"}}]}}]}]});
    const webhook = (signature: string) => originalFetch(base+"/webhook",{method:"POST",headers:{"content-type":"application/json","x-hub-signature-256":signature},body});
    assert.equal((await webhook(signMetaBody(body,"wrong"))).status,401);
    assert.equal((await post()).status,403);
    assert.equal((await webhook(signMetaBody(body,secret))).status,200);
    assert.equal((await post({path:"staff"})).status,200);
    assert.deepEqual(calls.map(x=>x.split(":").slice(0,2).join(":")),[`browser:${identity}@c.us`,`browser:${identity}@c.us`,`cloud:${identity}`,`cloud:${identity}`]);
  } finally {
    globalThis.fetch=originalFetch; server.close(); gate.close();
    for (const k of ["WHATSAPP_TRANSPORT","META_APP_SECRET","META_PHONE_NUMBER_ID","GATEWAY_CLINIC_ID","ENGINE_URL","INTERNAL_API_TOKEN"]) delete process.env[k];
  }
});
