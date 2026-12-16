import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
const work=mkdtempSync(join(tmpdir(),'hagz-capacity-'));
Object.assign(process.env,{DB_PATH:join(work,'db.sqlite'),LLM_API_KEY:'local-stub',INTERNAL_API_TOKEN:'local-test',LOG_LEVEL:'fatal'});
const reply=JSON.stringify({choices:[{message:{content:JSON.stringify({intent:'question',action:'reply',confidence:1,reply:'عيادة اختبار',slot:null,reason:null})}}]});
let latency=0;
const stub=createServer((q,r)=>{q.resume();q.on('end',()=>setTimeout(()=>{r.setHeader('content-type','application/json');r.end(reply);},latency));});
await new Promise<void>(r=>stub.listen(0,'127.0.0.1',r));
process.env.LLM_BASE_URL=`http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
const {createApp}=await import('../services/engine/src/server.js');
const {createClinic,getClinic,upsertClinic}=await import('../services/engine/src/db/clinic.js');
const {createAppointment}=await import('../services/engine/src/db/appointment.js');
const {getDbInstance,resetDbInstance}=await import('../services/engine/src/db.js');
const ids=[];
const clinic=(i:number)=>({name:`TEST ${i}`,slug:`test-${i}`,status:'active' as const,address:'Test Road',tz:'Africa/Cairo',slot_minutes:20,working_hours:{fri:[['09:00','18:00']] as [string,string][]}});
ids.push(upsertClinic(clinic(0)).id);
for(let i=1;i<8;i++)ids.push(createClinic(clinic(i)).id);
const http=createApp().listen(0,'127.0.0.1');
await new Promise<void>(r=>http.once('listening',r));
const url=`http://127.0.0.1:${(http.address() as AddressInfo).port}/internal/event`;
let seq=0;
try {
for(const [clinics,wave,waves,delay] of [[1,2,20,0],[4,8,15,0],[8,16,10,0],[8,16,3,350],[8,16,2,1000]]){
 latency=delay;
 const rss=process.memoryUsage().rss;const t=performance.now();const cpu=process.cpuUsage();const results=[];
 for(let i=0;i<waves;i++)results.push(...await Promise.all(Array.from({length:wave},async(_,n)=>{
  const ts=performance.now();const phone=`15550${String(++seq).padStart(6,'0')}`;
  const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-internal-token':'local-test'},body:JSON.stringify({type:'message.created',payload:{clinic_id:ids[n%clinics],phone,msgText:'ممكن أعرف شروط الزيارة؟',kind:'text',isMedia:false,ts:new Date().toISOString()}})});
  const text=(await res.json()).reply;return {code:res.status,ms:performance.now()-ts,valid:text==='عيادة اختبار'};
 })));
 const wall=performance.now()-t;const used=process.cpuUsage(cpu);const sorted=results.map(r=>r.ms).sort((a,b)=>a-b);
 console.log(JSON.stringify({clinics,wave,waves,delay,turns:results.length,ok:results.filter(r=>r.code===200&&r.valid).length,wallMs:Math.round(wall),p95:Math.round(sorted[Math.ceil(sorted.length*.95)-1]),tps:+(results.length*1000/wall).toFixed(2),cpuPercent:+((used.user+used.system)/10/wall).toFixed(1),rssMiB:[rss,process.memoryUsage().rss].map(x=>Math.round(x/1048576))}));
}
const t=performance.now();let conflicts=0,other=0;
await Promise.all(ids.flatMap(clinic_id=>Array.from({length:20},(_,i)=>Promise.resolve().then(()=>{
 try{createAppointment({clinic_id,phone:`1555011${String(i).padStart(4,'0')}`,name:'Synthetic',start_at:'2031-08-08T09:00:00',end_at:'2031-08-08T09:20:00',status:'confirmed'});}catch(e:any){if(e.code==='BOOKING_CONFLICT')conflicts++;else other++;}
}))));
const db=getDbInstance();const count=(db.prepare('select count(*) as n from appointment').get() as {n:number}).n;
console.log(JSON.stringify({writeRace:{attempts:160,count,conflicts,other,ms:Math.round(performance.now()-t),mode:db.pragma('journal_mode',{simple:true}),serializedSameProcess:true}}));
}finally{http.close();stub.close();resetDbInstance();rmSync(work,{recursive:true,force:true});}
