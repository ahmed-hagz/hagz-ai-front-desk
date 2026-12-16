import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.LLM_PROVIDER = 'gemini';
process.env.LLM_API_KEY = 'fake-gemini';
process.env.LLM_GROQ_FALLBACK_API_KEY = 'fake-groq';
process.env.LLM_MAX_ATTEMPTS = '4';
process.env.LLM_RETRY_BASE_MS = '50';
process.env.LLM_TURN_BUDGET_MS = '8000';
const { askLLM } = await import('../src/llm.js');
const original = globalThis.fetch;
after(() => { globalThis.fetch = original; });
const answer = JSON.stringify({choices:[{message:{content:JSON.stringify({intent:'question',action:'reply',confidence:0.98,reply:'أهلاً بيك',slot:null,reason:null})}}]});
const message = () => askLLM([{role:'user',content:'أهلاً، ممكن أعرف العنوان؟'}]);

test('Gemini retries HTTP 503 then Groq uses its own credential and reasoning budget',async()=>{
  const called:{url:string; token:string; body:any}[]=[];
  globalThis.fetch=async(url,options)=>{
    const u=String(url);
    called.push({url:u,token:new Headers(options?.headers).get('authorization')??'',body:JSON.parse(String(options?.body))});
    return u.includes('googleapis.com')?new Response('',{status:503}):new Response(answer);
  };
  assert.equal((await message()).reply,'أهلاً بيك');
  assert.equal(called.length,3);
  assert.equal(called[0].url,'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(called[0].token,'Bearer fake-gemini');
  assert.equal(called[0].body.reasoning_effort,undefined);
  assert.equal(called[2].url,'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(called[2].token,'Bearer fake-groq');
  assert.equal(called[2].body.model,'openai/gpt-oss-120b');
  assert.ok(called[2].body.max_tokens>=400);
});

test('long Retry-After skips premature Gemini retry; both providers exhausting budget leaves a fallback',async()=>{
  const called:string[]=[];
  globalThis.fetch=async(url)=>{
    const u=String(url);called.push(u);
    return new Response('',{status:429,headers:u.includes('googleapis.com')?{'retry-after':'60'}:{}});
  };
  const result=await message();
  assert.equal(called.filter(u=>u.includes('googleapis.com')).length,1);
  assert.equal(called.filter(u=>u.includes('api.groq.com')).length,3);
  assert.equal(result.action,'escalate');
  assert.ok(result.reply);
});

test('multiple model calls inside one patient turn share the same cap',async()=>{
  const { withLlmTurnBudget } = await import('../src/llm.js');
  let calls=0;
  globalThis.fetch=async()=>{calls++;return new Response('',{status:503});};
  await withLlmTurnBudget(async()=>{await message();await message();});
  assert.equal(calls,4);
});
