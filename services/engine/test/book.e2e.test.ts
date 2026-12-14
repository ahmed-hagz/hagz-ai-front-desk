/**
 * T015 [US1] — full Book journey end-to-end via a fake WhatsApp adapter
 * (quickstart.md scenario 1). Depends on T011–T014.
 *
 * The engine HTTP server (`../src/server.js`) and booking/conversation wiring do not
 * exist until the US1 implementation tasks, so importing them is the intended RED state.
 *
 * DB-backed and drives a real local LLM provider stub server, so it runs in
 * Docker / Linux VPS (research.md R11), not on the typecheck-only local box.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo } from "node:http";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { getClinic, upsertClinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { listAudit } from "../src/db/auditLog.js";
import { listNotifications, messageStats } from "../src/db/notification.js";
import { createApp } from "../src/server.js";
import { todayInZone } from "@ai-front-desk/contracts";

function dayInCairo(offset: number): string {
  const date = new Date(`${todayInZone("Africa/Cairo")}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

const CLINIC = "شارع النيل";
const WINDOW = [["09:00", "18:00"]];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce((acc, d) => ((acc[d] = WINDOW), acc), {});

let llmServer;

function startLlmStub() {
  llmServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      // The fake adapter MUST return a schema-valid LLM provider reply (llm-llm.md):
      // `reason` is required, and a concrete free slot lets the FR-003 re-validation pass so
      // the journey can actually advance past choosing_slot.
      const wrongDayCase = String(raw).includes("ميار عبد الله");
      const day = wrongDayCase ? dayInCairo(1) : "2036-08-09";
      const llmReply = {
        intent: "book",
        confidence: 0.95,
        action: "book-something",
        slot: { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` },
        reply: "حاضر",
        reason: null,
      };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(llmReply) } }] }));
    });
  });
  return new Promise((r) => llmServer.listen(0, "127.0.0.1", r));
}

const work = mkdtempSync(path.join(tmpdir(), "afd-e2e-"));
process.env.DB_PATH = path.join(work, "test.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

before(async () => {
  await startLlmStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}`;
  upsertClinic({ name: "عيادة النيل", address: CLINIC, working_hours: WORKING, slot_minutes: 20, doctors: [{ name: "طبيب العيادة", specialty: "عام" }], tz: "Africa/Cairo" });
});

after(() => {
  resetDbInstance();
  if (llmServer) llmServer.close();
  rmSync(work, { recursive: true, force: true });
});

test("Book journey: intent -> slot -> details -> confirm", async () => {
  const app = createApp();
  const send = (t) => request(app).post("/internal/event").set("x-internal-token", "test-internal-token").send({ type: "message.created", payload: { clinic_id: 1, phone: "01111111111", msgText: t, isMedia: false, kind: "text", ts: "2026-08-08T08:00:00Z" } });

  const offered = await send("I want to book tomorrow").expect(200);
  assert.match(offered.body.reply, /9:00 AM[\s\S]*Which time suits you\?/);
  await send("9:00 AM").expect(200);
  await send("My name is Maya Smith").expect(200);
  await send("yes").expect(200);

  const appts = listAppointments({});
  assert.equal(appts.length, 1);
  assert.equal(appts[0].status, "confirmed");

  // A booking leaves a dashboard record on its own: WhatsApp delivery is optional.
  const clinic = getClinic()!;
  const bookings = listNotifications(clinic.id, { kinds: ["booking"] });
  assert.equal(bookings.length, 1, "the booking never reached the dashboard");
  assert.equal(bookings[0].phone, "01111111111");
  assert.equal((bookings[0].detail as any)?.appointment_id, appts[0].id);

  // And the message counters moved: four patient messages in, at least one reply out.
  const stats = messageStats(clinic.id, new Date(Date.now() - 60_000).toISOString());
  assert.ok(stats.inbound >= 4, `inbound log = ${stats.inbound}`);
  assert.ok(stats.outbound >= 1, `outbound log = ${stats.outbound}`);
});

test("existing patient can cancel only after a second, affirmative turn", async () => {
  const { createAppointment } = await import('../src/db/appointment.js');
  const { createRemindersForAppointment } = await import('../src/db/reminder.js');
  const { todayInZone } = await import('@ai-front-desk/contracts');
  const app = createApp();
  const clinic = getClinic()!;
  const phone = '15550100102';
  const day = new Date(`${todayInZone(clinic.tz)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 2);
  const date = day.toISOString().slice(0,10);
  const a = createAppointment({clinic_id:clinic.id, phone, name:'مريم علي', start_at:`${date}T09:00:00`, end_at:`${date}T09:20:00`, status:'confirmed'});
  createRemindersForAppointment(a.id, a.start_at, clinic);
  const send = (t:string) => request(app).post('/internal/event').set('x-internal-token','test-internal-token')
    .send({type:'message.created', payload:{clinic_id: 1, phone,msgText:t,isMedia:false,kind:'text',ts:new Date().toISOString()}});
  const ask = await send('عايز ألغي موعد كشف الأسنان').expect(200);
  assert.match(ask.body.reply,/ألغي موعدك|أحوّل موعدك/);
  assert.doesNotMatch(ask.body.reply,/\d{4}-\d{2}-\d{2}/);
  assert.equal(listAppointments({clinicId:clinic.id}).find(x=>x.id===a.id)?.status,'confirmed');
  const confirm = await send('أيوه الغيه').expect(200);
  assert.match(confirm.body.reply,/تم إلغاء/);
  assert.equal(listAppointments({clinicId:clinic.id}).find(x=>x.id===a.id)?.status,'cancelled');
  assert.equal((getDbInstance().prepare('SELECT count(*) AS n FROM reminder WHERE appointment_id = ? AND status = ?')
    .get(a.id,'pending') as {n:number}).n,0);
});


test("a provider cannot book tomorrow when the patient says the day after tomorrow", async () => {
  const app = createApp();
  const phone = '15550100103';
  const r = await request(app).post('/internal/event').set('x-internal-token','test-internal-token').send({
    type:'message.created', payload:{clinic_id: 1, phone,msgText:'عايزة أحجز بعد بكرة الساعة 10 الصبح، اسمي ميار عبد الله',isMedia:false,kind:'text',ts:new Date().toISOString()}
  }).expect(200);
  assert.match(r.body.reply,/محجزتش/);
  assert.equal(listAppointments({clinicId:getClinic()!.id}).filter(x=>x.phone===phone).length,0);
});

test("rescheduling an exact open slot preserves the original row and replaces reminders only after yes", async () => {
  const { createAppointment } = await import('../src/db/appointment.js');
  const { createRemindersForAppointment } = await import('../src/db/reminder.js');
  const app=createApp();
  const clinic=getClinic()!;
  const phone='15550100104';
  const a=createAppointment({clinic_id:clinic.id,phone,name:'حسن محمود',start_at:`${dayInCairo(1)}T10:20:00`,end_at:`${dayInCairo(1)}T10:40:00`,status:'confirmed'});
  createRemindersForAppointment(a.id,a.start_at,clinic);
  const send=(t:string)=>request(app).post('/internal/event').set('x-internal-token','test-internal-token').send({type:'message.created',payload:{clinic_id: 1, phone,msgText:t,isMedia:false,kind:'text',ts:new Date().toISOString()}});
  const get=()=>listAppointments({clinicId:clinic.id}).filter(x=>x.phone===phone);
  const prompt=await send('عايز أأجل موعدي لبعد بكرة الساعة 10 الصبح').expect(200);
  assert.match(prompt.body.reply,/ألغي موعدك|أحوّل موعدك/);
  assert.equal(get()[0].start_at,a.start_at);
  const yes=await send('أيوه حوله').expect(200);
  assert.match(yes.body.reply,/تم تحويل موعدك/);
  assert.equal(get().length,1);
  assert.equal(get()[0].id,a.id);
  assert.equal(get()[0].start_at,`${dayInCairo(2)}T10:00:00`);
  const reminders = getDbInstance().prepare('SELECT status,scheduled_for FROM reminder WHERE appointment_id = ?').all(a.id) as {status:string,scheduled_for:string}[];
  assert.ok(reminders.some(r=>r.status==='superseded'));
  assert.ok(reminders.some(r=>r.status==='pending'&&r.scheduled_for.slice(0,10)===dayInCairo(2)));
});
