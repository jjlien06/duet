const { Conductor, connections } = require('../src/engine.cjs');
const { Store, DEFAULTS } = require('../src/core.cjs');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
(async()=>{
  const artifacts=path.resolve(__dirname,'../artifacts');fs.mkdirSync(artifacts,{recursive:true});
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'duet-live-'));
  const store=new Store(path.join(root,'state'));store.saveSettings({...DEFAULTS,effort:'low',timeoutMinutes:2});
  const ready=await connections();console.log(JSON.stringify(ready));
  if(!ready.codex.ready||!ready.claude.ready)throw new Error('Both subscription logins are required for the live smoke test.');
  const c=new Conductor(store,event=>{if(['agent.started','agent.completed','agent.failed','run.finished'].includes(event.event.type))console.log(event.event.type,event.event.message);});
  const r=await c.run({root,task:'Create a file named expected.txt containing exactly DUET_OK followed by a newline. This is an isolated integration smoke test. Do not change any other files or run additional agents. Confirm its content briefly.',mode:'review',provider:'codex',write:true,files:[],acceptance:'expected.txt must contain exactly DUET_OK followed by a newline.'});
  const content=fs.existsSync(path.join(root,'expected.txt'))?fs.readFileSync(path.join(root,'expected.txt'),'utf8'):null;
  const passed=r.status==='completed'&&content==='DUET_OK\n'&&r.agents.length===2&&r.agents.every(a=>a.status==='completed'&&a.usage.reported);
  fs.writeFileSync(path.join(artifacts,'live-smoke.json'),JSON.stringify({passed,workspace:root,status:r.status,error:r.error,result:r.result,review:r.review,agents:r.agents.map(a=>({provider:a.provider,status:a.status,usage:a.usage,error:a.error}))},null,2));
  console.log(JSON.stringify({passed,status:r.status,content,usage:r.agents.map(a=>({provider:a.provider,...a.usage}))}));
  if(!passed)process.exitCode=1;
})().catch(e=>{console.error(e);process.exitCode=1;});
