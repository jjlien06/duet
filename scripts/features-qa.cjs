const { _electron: electron } = require('playwright-core');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {Store,atomicJSON}=require('../src/core.cjs');
const {git,createIsolation,addWorktree,snapshotWorker,combine}=require('../src/worktrees.cjs');
(async()=>{
  const project=path.resolve(__dirname,'..'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'duet-feature-ui-')),root=path.join(dir,'repo'),data=path.join(dir,'app');
  fs.mkdirSync(root);await git(root,['init','-b','main']);fs.writeFileSync(path.join(root,'base.txt'),'original\n');await git(root,['add','.']);await git(root,['commit','-m','QA initial']);
  const store=new Store(path.join(data,'data'));atomicJSON(path.join(store.dir,'workspace.json'),{root});
  const iso=await createIsolation(store,root,'qa-isolated');const worker=await addWorktree(iso,'builder-1');fs.writeFileSync(path.join(worker.root,'addition.txt'),'isolated addition\n');await snapshotWorker(worker,'QA addition');iso.workers.push(worker);await combine(iso);iso.state='review_ready';
  const run={id:'qa-fixture',root,task:'QA fixture: isolated addition',category:'code',mode:'builders',write:true,status:'awaiting_apply',startedAt:Date.now(),finishedAt:Date.now(),agents:[{id:'builder-1',title:'QA builder output',root:worker.root,role:'builder',provider:'codex',status:'completed',text:'Added addition.txt in the isolated branch.'},{id:'implementer',title:'QA review output',root:iso.integration.root,role:'reviewer',provider:'claude',status:'completed',text:'QA fixture review: addition.txt is present. No live model was called.'}],events:[],isolation:iso,result:'QA fixture: combined changes ready to inspect.'};store.saveRun(run);
  const env={...process.env,DUET_TEST_DATA:data};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({args:[project],env});
  try{
    const page=await app.firstWindow(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.waitForSelector('#checkpoint-list', {state:'attached'});
    await page.locator('[data-view="history"]').click();await page.locator('[data-run="qa-fixture"]').click();
    await page.locator('#feedback-agent').selectOption('builder-1');await page.locator('#rate-good').click();await page.waitForFunction(()=>document.querySelector('#rating-status').textContent.includes('accepted'));
    await page.locator('[data-view="usage"]').click();assert.match(await page.locator('#learning-signals').textContent(),/1 \/ 1 accepted/);
    await page.locator('[data-view="mission"]').click();await page.locator('#checkpoint-new').click();await page.locator('#checkpoint-text').fill('QA checkpoint: completed addition.txt. Next inspect edge cases.');await page.locator('#checkpoint-provider').selectOption('claude');
    await page.screenshot({path:path.join(project,'artifacts/checkpoint-editor.png'),fullPage:true});
    await page.locator('#checkpoint-use').click();await page.waitForFunction(()=>document.querySelector('#checkpoint-banner').textContent.includes('Continuing:'));
    assert.equal(await page.locator('#provider').inputValue(),'claude');assert.equal(await page.locator('#write').isChecked(),false);
    await page.locator('#preview').click();await page.locator('#inspect[open]').waitFor();assert.match(await page.locator('#inspect-body').textContent(),/QA checkpoint: completed/);await page.locator('#close-dialog').click();
    await page.locator('[data-view="checkpoints"]').click();assert.equal(await page.locator('[data-checkpoint]').count(),1);
    await page.locator('[data-view="history"]').click();await page.locator('[data-run="qa-fixture"]').click();
    const noReview=await page.evaluate(head=>window.duet.apply('qa-fixture',head),iso.integration.head);assert.equal(noReview.ok,false);
    await page.locator('#review-changes').click();await page.locator('#changes-dialog[open]').waitFor();assert.match(await page.locator('#changes-diff').textContent(),/isolated addition/);assert.equal(fs.existsSync(path.join(root,'addition.txt')),false);
    await page.screenshot({path:path.join(project,'artifacts/isolated-diff-review.png'),fullPage:true});
    await page.locator('#changes-apply').click();await page.waitForFunction(()=>document.querySelector('#branch-details').textContent.includes('Applied to main'));
    assert.equal(fs.readFileSync(path.join(root,'addition.txt'),'utf8'),'isolated addition\n');
    await page.locator('[data-mode="builders"]').click();assert.equal(await page.locator('#write').isChecked(),true);assert.equal(await page.locator('#checkpoint-banner').isVisible(),false);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1100,800));assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
    assert.deepEqual(errors,[]);fs.writeFileSync(path.join(project,'artifacts/features-qa.json'),JSON.stringify({passed:true,checks:['rate individual result','display learning evidence','edit and persist checkpoint','prepare cross-provider continuation','prompt contains checkpoint','review required before apply','exact-revision diff','real Git fast-forward via UI','builder mode and scope controls'],errors},null,2));
    console.log('New desktop features passed with real Git branches and isolated QA records; no model calls.');
  }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
