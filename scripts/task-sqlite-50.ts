import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
if(isMainThread){
 const work=mkdtempSync(join(tmpdir(),'hagz-sql-workers-'));
 process.env.DB_PATH=join(work,'db.sqlite');
 const {createClinic}=await import('../services/engine/src/db/clinic.js');
 const {getDbInstance,resetDbInstance}=await import('../services/engine/src/db.js');
 const ids=Array.from({length:50},(_,i)=>createClinic({name:`Clinic ${i}`,slug:`clinic-${i}`,status:'active',address:'Test',working_hours:{},slot_minutes:20,tz:'Africa/Cairo'}).id);
 const flag=new SharedArrayBuffer(4);const signal=new Int32Array(flag);const ws=ids.slice(0,8).map((_,index)=>new Worker(new URL(import.meta.url),{workerData:{ids,index,flag}}));
 try {
 await Promise.all(ws.map(w=>new Promise<void>((r,j)=>{w.once('message',()=>r());w.once('error',j);})));const t=performance.now();
 const done=ws.map(w=>new Promise<any>((r,j)=>{w.once('message',r);w.once('error',j);}));
 Atomics.store(signal,0,1);Atomics.notify(signal,0);
 const results=await Promise.all(done);
 const db=getDbInstance();const counts=db.prepare('SELECT clinic_id,count(*) n FROM appointment GROUP BY clinic_id').all();
 console.log(JSON.stringify({workers:ws.length,attempts:ws.length*ids.length*20,results,counts,wallMs:Math.round(performance.now()-t),mode:db.pragma('journal_mode',{simple:true})}));
 } finally {await Promise.all(ws.map(w=>w.terminate()));resetDbInstance();rmSync(work,{recursive:true,force:true});}
}else{
 const {createAppointment,AppointmentConflictError}=await import('../services/engine/src/db/appointment.js');
 const {getDbInstance}=await import('../services/engine/src/db.js');getDbInstance();
 parentPort!.postMessage('ready');const a=new Int32Array(workerData.flag);Atomics.wait(a,0,0);
 let writes=0,conflicts=0;const other:Record<string,number>={};
 const t=performance.now();
 for(const clinic_id of workerData.ids){for(let k=0;k<20;k++){
  const d=new Date(Date.UTC(2031,7,8,9,k*20));const end=new Date(d.getTime()+1200000);
  try{createAppointment({clinic_id,phone:`1555010${workerData.index}123`,name:'Synthetic',start_at:d.toISOString().slice(0,19),end_at:end.toISOString().slice(0,19),status:'confirmed'});writes++;}
  catch(e:any){if(e instanceof AppointmentConflictError)conflicts++;else {const key=e.code??e.name;other[key]=(other[key]??0)+1;}}
 }}
 parentPort!.postMessage({writes,conflicts,other,ms:Math.round(performance.now()-t)});
}
