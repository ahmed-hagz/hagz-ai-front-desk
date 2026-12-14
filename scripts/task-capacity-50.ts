import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
const work=mkdtempSync(join(tmpdir(),'hagz-50-'));
Object.assign(process.env,{DB_PATH:join(work,'db.sqlite'),LLM_PROVIDER:'custom',LLM_API_KEY:'synthetic',INTERNAL_API_TOKEN:'synthetic',LOG_LEVEL:'fatal'});
const day=new Date(Date.now()+86400000).toLocaleDateString('en-CA',{timeZone:'Africa/Cairo'});
let provider=0, maxInFlight=0,inFlight=0, gateway=0;
const latency=[550,700,850,1000,1600];
const httpUrl=(s:Server)=>`http://127.0.0.1:${(s.address() as AddressInfo).port}`;
const listen=async(s:Server)=>{await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));return s;};
const stub=await listen(createServer((q,r)=>{let content='';q.on('data',c=>content+=c);q.on('end',()=>{
 const id=provider++; maxInFlight=Math.max(maxInFlight,++inFlight);
 const latest=JSON.parse(content).messages.at(-1).content;
 const book=latest.includes('اختبارحجز');
 const msg=book?{intent:'book',action:'book-something',confidence:1,reply:'تم حجز موعدك',patient_name:'مريم حسن',slot:{start_at:`${day}T10:00:00`,end_at:`${day}T10:20:00`},reason:null}:{intent:'question',action:'reply',confidence:1,reply:'نستقبل الاستفسارات عن مواعيد الزيارة.',slot:null,reason:null};
 setTimeout(()=>{inFlight--;r.setHeader('content-type','application/json');r.end(JSON.stringify({choices:[{message:{content:JSON.stringify(msg)}}]}));},latency[id%latency.length]);
});}));
const gatewayStub=await listen(createServer((q,r)=>{q.resume();q.on('end',()=>{const id=gateway++;setTimeout(()=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({ok:true,sent:'text'}));},[150,225,300,450,700][id%5]);});}));
process.env.LLM_BASE_URL=httpUrl(stub);
const {createApp}=await import('../services/engine/src/server.js');
const {createClinic,upsertClinic}=await import('../services/engine/src/db/clinic.js');
const {createAppointment}=await import('../services/engine/src/db/appointment.js');
const {getDbInstance,resetDbInstance}=await import('../services/engine/src/db.js');
const {dispatchDueReminders}=await import('../services/scheduler/src/reminders.js');
const {resetDbInstance:resetScheduler}=await import('../services/scheduler/src/db.js');
const {turnQueue}=await import('../services/engine/src/turnQueue.js');
const ids=[];
const h=Object.fromEntries(['sun','mon','tue','wed','thu','fri','sat'].map(d=>[d,[['09:00','18:00']]]));
const inClinic=(i:number)=>({name:`Clinic ${i}`,slug:`clinic-${i}`,status:'active' as const,address:'Test Road',tz:'Africa/Cairo',slot_minutes:20,working_hours:h,doctors:[{name:'د. نور',specialty:'أسنان'}]});
ids.push(upsertClinic(inClinic(0)).id);
for(let i=1;i<50;i++)ids.push(createClinic(inClinic(i)).id);
const db=getDbInstance();
const insert=db.prepare('INSERT INTO reminder(id, clinic_id, appointment_id, scheduled_for, status) VALUES (?,?,?,?,?)');
for(const id of ids){for(let i=0;i<2;i++){
 const a=createAppointment({clinic_id:id,phone:`1555${String(id).padStart(3,'0')}10${i}`,name:'Synthetic',doctor_name:'د. نور',start_at:`${day}T11:${i===0?'00':'20'}:00`,end_at:`${day}T11:${i===0?'20':'40'}:00`,status:'confirmed'});
 insert.run(`r-${id}-${i}`,id,a.id,new Date(Date.now()-60_000).toISOString(),'pending');
}}
const app=createApp().listen(0,'127.0.0.1');await new Promise<void>(r=>app.once('listening',r));
const url=httpUrl(app)+'/internal/event';
const t=performance.now();let seq=10000;
const cpu=process.cpuUsage();
let maxWaiting=0,maxRss=0;const monitor=setInterval(()=>{maxWaiting=Math.max(maxWaiting,turnQueue.snapshot().waiting);maxRss=Math.max(maxRss,process.memoryUsage().rss);},20);
const send=async(clinic:number,book=false)=>{const started=performance.now();const phone=`155501${++seq}`;
 const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-internal-token':'synthetic'},body:JSON.stringify({type:'message.created',payload:{clinic_id:clinic,phone,msgText:book?'اختبارحجز: عايزة أحجز كشف بكرة الساعة 10 الصبح، اسمي مريم حسن، أكد الحجز':'ممكن أعرف شروط الزيارة؟',kind:'text',isMedia:false,ts:new Date().toISOString()}})});
 const text=(await res.json()).reply;return {ms:performance.now()-started,status:res.status,text};};
let rr;
try{
 const jobs=dispatchDueReminders({gatewayUrl:httpUrl(gatewayStub)}).then(result=>({result,ms:Math.round(performance.now()-t)}));
 rr=await Promise.all(ids.flatMap(id=>[send(id),send(id,true),send(id,true)]));
 const done=performance.now()-t;const rem=await jobs;
 const sorted=rr.map(r=>r.ms).sort((a,b)=>a-b);
 const writes=db.prepare("SELECT count(*) AS n, count(distinct clinic_id) AS clinics FROM appointment WHERE start_at LIKE '%T10:00:00'").get();
 const reminders=db.prepare("SELECT status,count(*) AS n FROM reminder WHERE id LIKE 'r-%' GROUP BY status").all();
 const usage=process.cpuUsage(cpu);
 console.log('RESULT '+JSON.stringify({queue:Number(process.env.TURN_QUEUE_TOTAL??4),perClinic:Number(process.env.TURN_QUEUE_PER_CLINIC??2),providerCalls:provider,maxInFlight,maxWaiting,patientTurns:rr.length,non200:rr.filter(x=>x.status!==200).length,holding:rr.filter(x=>/تعطل لحظي/.test(x.text??'')).length,bookedReplies:rr.filter(x=>/تم حجز/.test(x.text??'')).length,p50:Math.round(sorted[74]),p95:Math.round(sorted[142]),p99:Math.round(sorted[148]),max:Math.round(sorted.at(-1)!),patientMs:Math.round(done),tps:+(rr.length*1000/done).toFixed(2),writes,rem,reminders,gatewayCalls:gateway,maxRssMiB:Math.round(maxRss/1048576),cpuSeconds:+((usage.system+usage.user)/1e6).toFixed(2)}));
}finally{clearInterval(monitor);app.close();stub.close();gatewayStub.close();resetScheduler();resetDbInstance();rmSync(work,{recursive:true,force:true});}
