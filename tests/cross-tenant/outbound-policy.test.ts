import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

const work = mkdtempSync(path.join(tmpdir(),"hagz-outbound-e2e-"));
const token = "synthetic-transport-token-not-used-outside-test";
const cold = "201000000041";
const patient = "201000000042";
const now = Date.now();
const scoped = {scope:"browser:fixture",clinic:1,transport:"browser" as const};
process.env.DB_PATH = path.join(work,"engine.sqlite");
process.env.INTERNAL_API_TOKEN = token;
process.env.PORTAL_SESSION_SECRET = "synthetic-portal-key-not-used-outside-test";
process.env.GATEWAY_CLINIC_ID = "1";
process.env.PHONE_MAP_FILE = path.join(work,"map.json");
process.env.PHONE_CHAT_SEED = `${cold}=${cold}@c.us`;

test("staff, imported contact map, forged engine message and manual reminder cannot open the outbound gate; bot booking can",async () => {
  const { createOutboundGate } = await import("../../services/gateway/src/outboundWindow.js");
  const { createGatewayApp, handleInbound } = await import("../../services/gateway/src/index.js");
  const { InboundFilter } = await import("../../services/gateway/src/receiveFilter.js");
  const proof = path.join(work,"proof.sqlite");
  const sent: Array<{to:string;text:string}> = [];
  const gate = createOutboundGate(proof, () => now, async (_route,to,text) => {sent.push({to,text});});
  const gateway = createGatewayApp(() => null,async () => assert.fail("ungated"),undefined,undefined,gate,() => "fixture").listen(0,"127.0.0.1");
  await once(gateway,"listening");
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  process.env.GATEWAY_URL = gatewayUrl;
  const { createApp } = await import("../../services/engine/src/server.js");
  const { getDbInstance, resetDbInstance } = await import("../../services/engine/src/db.js");
  const { createUser } = await import("../../services/engine/src/db/user.js");
  const { upsertClinic } = await import("../../services/engine/src/db/clinic.js");
  const { signPortalToken } = await import("../../services/engine/src/portalAuth.js");
  const { dispatchDueReminders } = await import("../../services/scheduler/src/reminders.js");
  const { resetDbInstance: resetScheduler } = await import("../../services/scheduler/src/db.js");
  const clinic = upsertClinic({name:"Fixture",address:"Fixture St",tz:"UTC",slot_minutes:20,doctors:[{name:"Doctor"}],working_hours:Object.fromEntries(["mon","tue","wed","thu","fri","sat","sun"].map(d=>[d,[["09:00","18:00"]]]))});
  const owner = createUser({clinic_id:clinic.id,email:"owner@test.invalid",password:"synthetic-password",role:"owner"});
  const bearer = signPortalToken({userId:owner.id,clinicId:clinic.id,email:owner.email,role:owner.role});
  const engine = createApp().listen(0,"127.0.0.1"); await once(engine,"listening");
  const engineUrl = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
  process.env.ENGINE_URL = engineUrl;
  const post = (url:string,body:unknown, headers:Record<string,string>={}) => fetch(url,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(body)});
  const auth = {Authorization:`Bearer ${bearer}`};
  const internal = {"x-internal-token":token};
  try {
    const future = new Date(now+72*3600_000).toISOString().slice(0,10);
    assert.equal((await post(engineUrl+"/api/portal/appointments/manual",{name:"Manual Patient",phone:cold,start_at:`${future}T12:00`},auth)).status,200);
    assert.equal((await post(engineUrl+"/internal/event",{type:"message.created",payload:{clinic_id:1,phone:cold,msgText:"Hi",isMedia:false,kind:"text",ts:new Date().toISOString()}},internal)).status,200);
    const db = getDbInstance();
    assert.ok(db.prepare("select 1 from message_log where phone=? and direction='in'").get(cold));
    for (const route of [`/api/portal/inbox/${cold}/send`,`/api/conversations/${cold}/send`]) {
      assert.equal((await post(engineUrl+route,{message:"cold"},auth)).status,403);
    }
    assert.equal((await post(gatewayUrl+"/internal/send",{clinicId:1,phone:cold,text:"cold",inbound:true},internal)).status,403);
    const doTick = () => dispatchDueReminders({gatewayUrl,now:new Date(now).toISOString()});
    const due = (phone:string) => db.prepare(`UPDATE reminder SET scheduled_for=?,run_after=NULL,next_attempt_at=NULL WHERE id=(SELECT r.id FROM reminder r JOIN appointment a ON a.id=r.appointment_id WHERE a.phone=? AND r.status='pending' LIMIT 1)`).run(new Date(now-5_000).toISOString(),phone);
    assert.equal(due(cold).changes,1);
    assert.equal((await doTick()).failed,1);
    assert.deepEqual(sent,[]);
    let tick = now;
    const filter = new InboundFilter(() => tick); filter.beginPairing(tick-10_000);
    const inbound = async (text:string) => {
      tick += 2000;
      return handleInbound({from:`${patient}@c.us`,body:text,type:"chat",timestamp:Math.floor(tick/1000)},filter,
        async(to,reply) => {await gate.deliver({clinic:1,route:scoped,recipient:to,path:"bot_reply",text:reply});},
        msg => {gate.remember(scoped,msg.from,now-1_000);});
    };
    await inbound("I want to book tomorrow");
    assert.match(sent.at(-1)?.text??"",/Which time suits you/);
    await inbound("9:00 AM"); await inbound("My name is Maya Smith"); await inbound("yes");
    assert.ok(db.prepare("select 1 from appointment where phone=? and status='confirmed' and source='whatsapp'").get(patient));
    assert.equal(due(patient).changes,1);
    assert.equal((await doTick()).sent,1);
    assert.equal(sent.at(-1)?.to,`${patient}@c.us`);
    assert.match(sent.at(-1)?.text??"",/تذكير/);
    const audit = new DatabaseSync(proof);
    try {
      const rows = audit.prepare("select clinic,recipient,path,reason,at_ms from refused_send order by id").all();
      assert.deepEqual(rows.map(r=>r.path),["staff","staff","internal_api","reminder"]);
      assert.ok(rows.every(r=>r.clinic===1 && r.recipient===cold && r.reason==="no_prior_inbound" && Number(r.at_ms)>0));
    } finally {audit.close();}
  } finally { engine.close(); gateway.close(); resetScheduler(); resetDbInstance(); gate.close(); rmSync(work,{recursive:true,force:true}); }
});
