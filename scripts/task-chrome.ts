import puppeteer from 'puppeteer';
import {mkdtempSync,rmSync,readdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const root=mkdtempSync(join(tmpdir(),'hagz-browser-test-'));
const bins=[];
function measurements(pid:number){
 const rows=execFileSync('ps',['-eo','pid=,ppid='],{encoding:'utf8'}).trim().split('\n').map(l=>l.trim().split(/\s+/).map(Number));
 const pids=new Set([pid]);let changed=true;while(changed){const size=pids.size;for(const [p,pp] of rows)if(pids.has(pp))pids.add(p);changed=pids.size!==size;}
 let pss=0,cpu=0;for(const p of pids){try{const m=readFileSync(`/proc/${p}/smaps_rollup`,'utf8').match(/^Pss:\s+(\d+)/m);pss+=Number(m?.[1]??0);const stat=readFileSync(`/proc/${p}/stat`,'utf8').split(') ')[1].split(' ');cpu+=Number(stat[11])+Number(stat[12]);}catch{}}
 return {pss,cpu,processes:pids.size};
}
try {
for(let i=0;i<4;i++){
 const browser=await puppeteer.launch({executablePath:'/usr/bin/google-chrome',headless:true,userDataDir:join(root,String(i)),args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--no-first-run','--disable-background-networking']});bins.push(browser);
 const p=(await browser.pages())[0];await p.setContent(`<main><h1>Local synthetic browser fixture</h1><script>const d=document.querySelector('main');for(let i=0;i<1000;i++){const n=document.createElement('p');n.textContent='Synthetic chat row '+i;d.appendChild(n);}</script></main>`);
}
const stage=()=>bins.map(b=>measurements(b.process()!.pid!));
for(const load of ['idle','synthetic-active']){
 if(load==='synthetic-active')for(const browser of bins){const page=(await browser.pages())[0];await page.evaluate(()=>{setInterval(()=>{const root=document.querySelector('main')!;for(let i=0;i<100;i++){const n=document.createElement('div');n.textContent='new synthetic message';root.appendChild(n);root.firstElementChild?.remove();}void (root as HTMLElement).offsetHeight;},100);});}
 const first=stage();const start=performance.now();await new Promise(r=>setTimeout(r,10_000));const last=stage();const duration=(performance.now()-start)/1000;
 console.log(JSON.stringify({load,duration,clock:Number(execFileSync('getconf',['CLK_TCK'],{encoding:'utf8'}).trim()),results:last.map((x,i)=>({pssMiB:+(x.pss/1024).toFixed(1),cpuTicks:x.cpu-first[i].cpu,processes:x.processes}))}));
}
} finally{await Promise.all(bins.map(b=>b.close()));rmSync(root,{recursive:true,force:true});}
