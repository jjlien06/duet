const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store, DEFAULTS } = require('../src/core.cjs');
const { Conductor, preview } = require('../src/engine.cjs');
const { git, createIsolation, addWorktree, snapshotWorker, combine, changePreview, applyReviewed, repository } = require('../src/worktrees.cjs');
const { createCheckpoint, checkpoints, saveCheckpoint } = require('../src/checkpoints.cjs');
const { rateAgent, routingSettings } = require('../src/learning.cjs');
const ready = { codex:{ready:true}, claude:{ready:true} };
const usage = {input:100,output:20,cached:20,reported:true};
function temp(t) {const dir=fs.mkdtempSync(path.join(os.tmpdir(),'duet-v2-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
async function setup(t) {
  const dir=temp(t),root=path.join(dir,'repo');fs.mkdirSync(root);await git(root,['init','-b','main']);
  fs.writeFileSync(path.join(root,'base.txt'),'base\n');await git(root,['add','.']);await git(root,['commit','-m','initial']);
  return {dir,root,store:new Store(path.join(dir,'data'))};
}
async function prepared(t, conflict=false) {
  const {root,store}=await setup(t);const iso=await createIsolation(store,root,'test-id');
  for(let i=1;i<=2;i++) {const worker=await addWorktree(iso,'builder-'+i);fs.writeFileSync(path.join(worker.root,conflict?'base.txt':`new-${i}.txt`),`worker ${i}\n`);await snapshotWorker(worker,'Task '+i);iso.workers.push(worker);}
  return {root,store,iso};
}
test('isolated builders leave original untouched; review then fast-forward applies both changes',async t=>{
  const {root,iso}=await prepared(t);assert.equal(await git(root,['rev-parse','HEAD']),iso.base);assert.equal(fs.existsSync(path.join(root,'new-1.txt')),false);
  await combine(iso);iso.state='review_ready';const p=await changePreview(iso);assert.match(p.diff,/worker 1/);assert.match(p.diff,/worker 2/);
  await applyReviewed(iso,p.head);assert.equal(fs.readFileSync(path.join(root,'new-1.txt'),'utf8'),'worker 1\n');assert.equal(fs.readFileSync(path.join(root,'new-2.txt'),'utf8'),'worker 2\n');assert.equal(iso.state,'applied');
  await assert.rejects(applyReviewed(iso,p.head),/not awaiting/);
});
test('merge conflict is contained to integration; worker commits survive and original stays clean',async t=>{
  const {root,iso}=await prepared(t,true);await assert.rejects(combine(iso),/could not be combined/);assert.equal(iso.state,'conflict');assert.deepEqual(iso.conflicts,['base.txt']);
  assert.equal(fs.readFileSync(path.join(root,'base.txt'),'utf8'),'base\n');assert.equal(await git(root,['status','--porcelain']),'');
  for(const w of iso.workers)assert.equal(await git(w.root,['rev-parse','HEAD']),w.head);
});
test('dirty original refuses isolation without stashing or deleting edits',async t=>{
  const {root,store}=await setup(t);fs.writeFileSync(path.join(root,'base.txt'),'my change');await assert.rejects(createIsolation(store,root,'id'),/uncommitted/);assert.equal(fs.readFileSync(path.join(root,'base.txt'),'utf8'),'my change');
});
test('moved original branch rejects apply and retains reviewed branch',async t=>{
  const {root,iso}=await prepared(t);await combine(iso);iso.state='review_ready';const p=await changePreview(iso);
  fs.writeFileSync(path.join(root,'other.txt'),'other');await git(root,['add','.']);await git(root,['commit','-m','other work']);
  await assert.rejects(applyReviewed(iso,p.head),/moved/);assert.equal(fs.existsSync(path.join(root,'new-1.txt')),false);assert.equal(iso.state,'review_ready');
});
test('dirty or modified integration and wrong review revision reject application',async t=>{
  const {iso}=await prepared(t);await combine(iso);iso.state='review_ready';const p=await changePreview(iso);
  await assert.rejects(applyReviewed(iso,'bad-revision'),/revision changed/);
  fs.writeFileSync(path.join(iso.integration.root,'new-1.txt'),'changed after review');await assert.rejects(applyReviewed(iso,p.head),/uncommitted/);
  await git(iso.integration.root,['add','.']);await git(iso.integration.root,['commit','-m','changed']);await assert.rejects(changePreview(iso),/changed after review/);
});
test('builder Git history tampering is detected before snapshot',async t=>{
  const {root,store}=await setup(t);const iso=await createIsolation(store,root,'tamper');const w=await addWorktree(iso,'builder-1');await git(w.root,['commit','--allow-empty','-m','agent commit']);await assert.rejects(snapshotWorker(w,'task'),/changed Git history/);
});
test('applying a branch refuses to overwrite a local ignored file',async t=>{
  const {root,store}=await setup(t);
  fs.writeFileSync(path.join(root,'.gitignore'),'local.txt\n');await git(root,['add','.gitignore']);await git(root,['commit','-m','ignore local data']);
  fs.writeFileSync(path.join(root,'local.txt'),'keep my local data');
  const iso=await createIsolation(store,root,'ignored-collision'),worker=await addWorktree(iso,'builder-1');
  fs.writeFileSync(path.join(worker.root,'.gitignore'),'');fs.writeFileSync(path.join(worker.root,'local.txt'),'new tracked content');
  await snapshotWorker(worker,'Add tracked file');iso.workers.push(worker);await combine(iso);iso.state='review_ready';const p=await changePreview(iso);
  await assert.rejects(applyReviewed(iso,p.head));assert.equal(fs.readFileSync(path.join(root,'local.txt'),'utf8'),'keep my local data');assert.equal(await git(root,['rev-parse','HEAD']),iso.base);
});
test('subdirectory workspace and detached HEAD are rejected',async t=>{
  const {root}=await setup(t);fs.mkdirSync(path.join(root,'sub'));await assert.rejects(repository(path.join(root,'sub')),/repository root/);
  await git(root,['checkout','--detach']);await assert.rejects(repository(root),/Check out a branch/);
});
test('full builders orchestration uses parallel worktrees and a read-only integration review',async t=>{
  const {root,store}=await setup(t);let concurrent=0,peak=0,reviewRoot;
  const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async(provider,o)=>{
    if(o.schemaPath)return{text:JSON.stringify({tasks:[{title:'A',task:'Create a.txt'},{title:'B',task:'Create b.txt'}]}),usage};
    if(o.write){concurrent++;peak=Math.max(peak,concurrent);await new Promise(r=>setTimeout(r,25));const name=o.root.endsWith('builder-1')?'a.txt':'b.txt';fs.writeFileSync(path.join(o.root,name),'done');concurrent--;return{text:'Created '+name,usage};}
    reviewRoot=o.root;assert.equal(concurrent,0);assert.ok(fs.existsSync(path.join(o.root,'a.txt')));assert.ok(fs.existsSync(path.join(o.root,'b.txt')));return{text:'Both changes reviewed',usage};
  }});
  const r=await c.run({root,task:'Create a.txt and b.txt',mode:'builders',provider:'auto',write:true,category:'code'});
  assert.equal(r.status,'awaiting_apply',r.error);assert.equal(peak,2);assert.equal(r.agents.length,4);assert.equal(r.isolation.state,'review_ready');assert.equal(reviewRoot,r.isolation.integration.root);assert.equal(fs.existsSync(path.join(root,'a.txt')),false);
});
test('failed builder leaves its partial work preserved without integration',async t=>{
  const {root,store}=await setup(t);store.saveSettings({...DEFAULTS,maxWorkers:1});
  const c=new Conductor(store,()=>{},{connections:async()=>ready,invoke:async(p,o)=>o.schemaPath?{text:'{"tasks":[{"title":"A","task":"Create a file"}]}',usage}:(fs.writeFileSync(path.join(o.root,'partial.txt'),'partial'),{text:'Partial work',error:'Stopped',errorType:'provider',usage})});
  const r=await c.run({root,task:'Build',mode:'builders',provider:'auto',write:true});assert.equal(r.status,'failed');assert.equal(r.isolation.integration,undefined);assert.equal(fs.readFileSync(path.join(r.isolation.workers[0].root,'partial.txt'),'utf8'),'partial');
});
function savedRun(store,root,id='run',provider='codex') {
  const run={id,root,task:'Fix the parser',acceptance:'All parser cases covered',category:'debug',status:'completed',startedAt:Date.now(),agents:[{id:'main',root,title:'Fix',role:'implementer',provider,status:'completed',text:'Fixed parsing. Evidence: parser.js. Remaining: check Unicode.'}],events:[]};store.saveRun(run);return run;
}
test('editable checkpoint persists and crosses providers in a new scoped session',async t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));savedRun(store,root);
  const cp=createCheckpoint(store,'run','main');saveCheckpoint(store,cp.id,'Progress: parser fixed. Next: inspect Unicode handling.');
  const reboot=new Store(store.dir);assert.equal(checkpoints(reboot).length,1);
  let seen;const c=new Conductor(reboot,()=>{},{connections:async()=>ready,invoke:async(p,o)=>{seen={p,o};return{text:'Continued',usage};}});
  const r=await c.run({root,task:'Continue remaining work',mode:'solo',provider:'claude',write:false,checkpointId:cp.id});
  assert.equal(r.status,'completed');assert.equal(r.parentRunId,'run');assert.equal(seen.p,'claude');assert.match(seen.o.prompt,/parser fixed/);assert.equal(seen.o.root,fs.realpathSync(root));assert.equal(seen.o.sessionId,undefined);
});
test('checkpoint cannot be silently redirected to another workspace or fan out',t=>{
  const root=temp(t),other=temp(t),store=new Store(path.join(root,'data'));savedRun(store,root);const cp=createCheckpoint(store,'run','main');
  assert.throws(()=>preview({root:other,task:'Continue',mode:'solo',provider:'auto',checkpointId:cp.id},DEFAULTS,store),/workspace/);
  assert.throws(()=>preview({root,task:'Continue',mode:'team',provider:'auto',checkpointId:cp.id},DEFAULTS,store),/Solo/);
});
test('failed-agent checkpoint preserves its isolated workspace',t=>{
  const root=temp(t),work=path.join(root,'work');fs.mkdirSync(work);const store=new Store(path.join(root,'data'));const r=savedRun(store,root);r.status='failed';r.agents[0].root=work;r.agents[0].status='failed';r.agents[0].error='timeout';store.saveRun(r);const cp=createCheckpoint(store,'run','main');assert.equal(cp.root,work);assert.match(cp.text,/timeout/);
});
test('ratings are idempotent, editable and cannot be sourced from demos',t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));const r=savedRun(store,root);rateAgent(store,'run','main','accepted');rateAgent(store,'run','main','accepted');assert.equal(Object.keys(store.read('ratings',{})).length,1);rateAgent(store,'run','main','rework');assert.equal(store.read('ratings',{})['run:main'].outcome,'rework');rateAgent(store,'run','main','clear');assert.equal(Object.keys(store.read('ratings',{})).length,0);
  r.demo=true;store.saveRun(r);assert.throws(()=>rateAgent(store,'run','main','accepted'),/real/);
});
test('learning requires two samples per provider and is bounded, task-specific, and optional',t=>{
  const root=temp(t),store=new Store(path.join(root,'data'));
  for(const p of ['codex','claude'])for(let i=0;i<2;i++){const id=p+i;savedRun(store,root,id,p);rateAgent(store,id,'main',p==='codex'?'accepted':'rework');}
  const learned=routingSettings(store,DEFAULTS,'debug','implementer',root);assert.equal(learned.evidence.ready,true);assert.ok(learned.settings.codexWeight>50);assert.ok(learned.settings.codexWeight<=65);
  assert.equal(routingSettings(store,DEFAULTS,'writing','implementer',root).settings.codexWeight,50);
  assert.equal(routingSettings(store,{...DEFAULTS,routingPolicy:'balanced'},'debug','implementer',root).settings.codexWeight,50);
  assert.equal(routingSettings(store,{...DEFAULTS,codexWeight:0},'debug','implementer',root).settings.codexWeight,0);
  rateAgent(store,'claude1','main','clear');assert.equal(routingSettings(store,DEFAULTS,'debug','implementer',root).settings.codexWeight,50);
});
