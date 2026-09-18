const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DEFAULTS, subscriptionEnv, normalizeUsage, classifyError, chooseProvider, buildContext, clip, parsePlan, Store, validateSettings } = require('../src/core.cjs');
const { argsFor, EventParser, Conductor, invoke, preview, lockWorkspace } = require('../src/engine.cjs');
function temp(t) { const d=fs.mkdtempSync(path.join(os.tmpdir(),'duet-test-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d; }
const ready={codex:{ready:true},claude:{ready:true}};
const usage={input:100,output:20,cached:30,cacheWrite:0,reported:true};
const request=root=>({root,task:'Inspect the source and report the issue',mode:'solo',provider:'auto',write:false});
test('subscription environment removes API, proxy and cloud overrides without modifying the parent',()=>{
  const input={PATH:'/usr/bin',HOME:'/home/test',OPENAI_API_KEY:'private',ANTHROPIC_API_KEY:'private',ANTHROPIC_BASE_URL:'https://proxy',CLAUDE_CODE_USE_BEDROCK:'1',CODEX_API_KEY:'private',CLAUDE_CODE_OAUTH_TOKEN:'private'};
  const env=subscriptionEnv(input);assert.equal(env.OPENAI_API_KEY,undefined);assert.equal(env.ANTHROPIC_API_KEY,undefined);assert.equal(env.ANTHROPIC_BASE_URL,undefined);assert.equal(env.CLAUDE_CODE_USE_BEDROCK,undefined);assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN,undefined);assert.equal(input.OPENAI_API_KEY,'private');assert.equal(env.HOME,input.HOME);
});
test('normalizes cache semantics without double counting Codex cached tokens',()=>{
  assert.equal(normalizeUsage('codex',{input_tokens:100,cached_input_tokens:70,output_tokens:20}).input,100);
  const c=normalizeUsage('claude',{input_tokens:10,cache_read_input_tokens:70,cache_creation_input_tokens:20,output_tokens:30});assert.equal(c.input,100);assert.equal(c.cached,70);assert.equal(c.output,30);
});
test('routing follows recent call ratio, pauses and explicit selection',()=>{
  const options={ready,usage:{codex:8,claude:2},settings:DEFAULTS};
  assert.equal(chooseProvider(options),'claude');
  assert.equal(chooseProvider({...options,limits:{claude:{until:Date.now()+50000}}}),'codex');
  assert.equal(chooseProvider({...options,requested:'codex'}),'codex');
  assert.throws(()=>chooseProvider({...options,requested:'claude',ready:{codex:{ready:true}}}),/unavailable/);
  assert.equal(chooseProvider({...options,settings:{...DEFAULTS,codexWeight:100}}),'codex');
});
test('classifies explicit quota errors independently from authentication errors',()=>{
  assert.equal(classifyError('429 rate limit exceeded'),'rate_limit');assert.equal(classifyError('Please log in'),'auth');assert.equal(classifyError('Syntax error'),'provider');
});
test('context deduplicates content and bounds excerpts',t=>{
  const root=temp(t);fs.writeFileSync(path.join(root,'a.txt'),'x'.repeat(20000));fs.writeFileSync(path.join(root,'b.txt'),'x'.repeat(20000));
  const c=buildContext(root,['a.txt','b.txt'],4000);assert.ok(c.text.length<=4000);assert.ok(c.warnings.some(x=>x.includes('Duplicate')));assert.equal(c.originalChars,20000);assert.match(c.text,/shortened/);
});
test('context rejects secrets, traversal and symlink escapes',t=>{
  const dir=temp(t), root=path.join(dir,'root');fs.mkdirSync(root);fs.writeFileSync(path.join(dir,'outside.txt'),'private');fs.symlinkSync(path.join(dir,'outside.txt'),path.join(root,'link'));
  assert.throws(()=>buildContext(root,['../outside.txt']),/inside/);assert.throws(()=>buildContext(root,['link']),/inside/);assert.throws(()=>buildContext(root,['.env']),/private/);
});
test('plan validation rejects too many tasks and malformed assignments',()=>{
  assert.throws(()=>parsePlan('{"tasks":[]}'));assert.throws(()=>parsePlan('{"tasks":[{"title":"a","task":""}]}'));
  assert.equal(parsePlan('```json\n{"tasks":[{"title":"a","task":"inspect a"}]}\n```')[0].id,'research-1');
});
test('settings reject invalid budgets and model command payloads',()=>{
  assert.throws(()=>validateSettings({softTokenBudget:-1}));assert.throws(()=>validateSettings({codexModel:'x; rm -rf'}));assert.equal(validateSettings({effort:'low'}).effort,'low');
});
test('CLI arguments enforce subscription mode and do not bypass permissions',()=>{
  for(const provider of ['codex','claude']){
    const args=argsFor(provider,{write:false,settings:DEFAULTS});assert.ok(!args.join(' ').includes('dangerously'));assert.ok(args.join(' ').includes('chatgpt')||args.join(' ').includes('claudeai'));
  }
  const a=argsFor('claude',{write:true,settings:DEFAULTS});assert.equal(a[a.indexOf('--tools')+1],'Read,Glob,Grep,Edit,Write');assert.ok(a.includes('--restricted'));
});
test('Codex parser retains final output and excludes reasoning from UI',()=>{
  const messages=[];const p=new EventParser('codex',(...e)=>messages.push(e));p.accept({type:'thread.started',thread_id:'session'});p.accept({type:'item.completed',item:{type:'reasoning',text:'private internal'}});p.accept({type:'item.completed',item:{type:'agent_message',text:'Result'}});p.accept({type:'turn.completed',usage:{input_tokens:10,output_tokens:2}});
  assert.equal(p.text,'Result');assert.equal(p.sessionId,'session');assert.equal(p.usage.input,10);assert.equal(messages.length,1);
});
test('Claude result schema, errors, and denied tools are preserved',()=>{
  const p=new EventParser('claude');p.accept({type:'result',subtype:'success',structured_output:{tasks:[{title:'x',task:'y'}]},usage:{input_tokens:10},permission_denials:[{tool_name:'Bash'}]});assert.equal(JSON.parse(p.text).tasks.length,1);assert.deepEqual(p.denials,['Bash']);
  p.accept({type:'result',subtype:'error_max_turns',is_error:true,errors:['Stopped']});assert.equal(p.error,'Stopped');
});
test('preview uses no model and retains original task plus criteria',t=>{
  const p=preview({...request(temp(t)),acceptance:'Must include file paths'},DEFAULTS);assert.match(p.prompt,/Inspect the source/);assert.match(p.prompt,/Must include file paths/);assert.equal(p.maxCalls,1);
});
test('workspace lock prevents concurrent runs and releases cleanly',t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));const unlock=lockWorkspace(store,root);assert.throws(()=>lockWorkspace(store,root),/Another/);unlock();lockWorkspace(store,root)();
});
test('single-agent workflow records one call, result and usage',async t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));let calls=0;
  const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async()=>{calls++;return{text:'Answer',usage};}});
  const r=await c.run(request(root));assert.equal(calls,1);assert.equal(r.status,'completed');assert.equal(r.result,'Answer');assert.equal(store.stats().codex.input,100);assert.equal(c.active,false);
});
test('second opinion uses the other provider with no write tools',async t=>{
  const root=temp(t),store=new Store(path.join(root,'data')),calls=[];
  const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async(p,o)=>{calls.push({p,write:o.write});return{text:'Done',usage};}});
  const r=await c.run({...request(root),mode:'review',write:true});assert.equal(r.status,'completed');assert.deepEqual(calls,[{p:'codex',write:true},{p:'claude',write:false}]);
});
test('team runs bounded research in parallel before the sole writer',async t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));let running=0,peak=0,writes=0;
  const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async(p,o)=>{
    if(o.schemaPath)return{text:JSON.stringify({tasks:[{title:'A',task:'Inspect module A'},{title:'B',task:'Inspect module B'}]}),usage};
    if(o.write){assert.equal(running,0);writes++;return{text:'Implemented',usage};}
    running++;peak=Math.max(peak,running);await new Promise(r=>setTimeout(r,20));running--;return{text:'Findings',usage};
  }});
  const r=await c.run({...request(root),mode:'team',write:true});assert.equal(r.status,'completed');assert.equal(r.agents.length,4);assert.equal(peak,2);assert.equal(writes,1);
});
test('quota fallback happens once for read-only work and never repeats a writer',async t=>{
  const root=temp(t);
  for(const write of [false,true]){
    const store=new Store(path.join(root,write?'writes':'reads'));const calls=[];
    const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async p=>{calls.push(p);return p==='codex'?{text:'',error:'429 rate limit',errorType:'rate_limit',usage}:{text:'Recovered',usage};}});
    const r=await c.run({...request(root),write});assert.equal(calls.length,write?1:2);assert.equal(r.status,write?'failed':'completed');assert.ok(store.limits().codex.until>Date.now());
  }
});
test('soft budget skips review but keeps the completed answer',async t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));store.saveSettings({...DEFAULTS,softTokenBudget:1000});let calls=0;
  const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async()=>{calls++;return{text:'Complete answer',usage:{...usage,input:2000}};}});
  const r=await c.run({...request(root),mode:'review'});assert.equal(calls,1);assert.equal(r.result,'Complete answer');assert.equal(r.status,'completed_with_warnings');assert.match(r.review,/budget/);
});
test('missing reviewer preserves primary output and reports incomplete review',async t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));
  const c=new Conductor(store,()=>{},{connections:async()=>({codex:{ready:true}}),invoke:async()=>({text:'Answer',usage})});
  const r=await c.run({...request(root),mode:'review'});assert.equal(r.result,'Answer');assert.equal(r.status,'completed_with_warnings');assert.match(r.review,/unavailable/);
});
test('cancellation terminates a real child process and returns a cancelled result',async t=>{
  const root=temp(t),file=path.join(root,'fake-cli');fs.writeFileSync(file,'#!/bin/sh\nsleep 30\n',{mode:0o700});const controller=new AbortController();
  const started=Date.now();const result=invoke('codex',{bin:file,root,settings:DEFAULTS,prompt:'test',signal:controller.signal});setTimeout(()=>controller.abort(),100);
  const r=await result;assert.equal(r.errorType,'cancelled');assert.ok(Date.now()-started<5000);
});
test('subprocess parser handles split JSON and fails closed without final result',async t=>{
  const root=temp(t),file=path.join(root,'fake-cli');fs.writeFileSync(file,'#!/bin/sh\nprintf \'{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}\\n\'\n',{mode:0o700});
  const r=await invoke('codex',{bin:file,root,settings:DEFAULTS,prompt:'test'});assert.ok(r.error);assert.equal(r.text,'hi');
});
test('usage totals ignore simulations and include historical runs beyond the UI limit',t=>{
  const root=temp(t),store=new Store(root);
  for(let i=0;i<202;i++)store.saveRun({id:String(i),startedAt:i,demo:i===0,agents:[{provider:'codex',startedAt:Date.now(),usage}]});
  assert.equal(store.runs().length,200);assert.equal(store.stats().codex.calls,201);assert.equal(store.stats().codex.input,20100);
  assert.equal(store.dailyUsage().reduce((n,d)=>n+d.codex,0),201*120);
});
test('clipped handoffs retain both beginning and end within budget',()=>{const s=clip('START'+'x'.repeat(10000)+'END',1000);assert.ok(s.length<=1000);assert.ok(s.startsWith('START'));assert.ok(s.endsWith('END'));});
