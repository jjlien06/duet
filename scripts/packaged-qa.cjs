const { _electron: electron }=require('playwright-core');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os'),assert=require('node:assert/strict');
(async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'duet-package-'));
  const env={...process.env,DUET_TEST_DATA:temp};delete env.ELECTRON_RUN_AS_NODE;
  const app=await electron.launch({executablePath:path.join(os.homedir(),'Applications/Duet.app/Contents/MacOS/Duet'),env,timeout:30000});
  try{
    const page=await app.firstWindow();await page.waitForFunction(()=>document.querySelector('#claude-badge').textContent==='Connected');
    const r=await page.evaluate(()=>window.duet.snapshot());assert.ok(r.ok);assert.equal(r.value.active,false);
    const auth=await page.evaluate(()=>window.duet.connections());assert.ok(auth.value.codex.ready);assert.ok(auth.value.claude.ready);
    const info=await app.evaluate(({app})=>({name:app.name,packaged:app.isPackaged,version:app.getVersion()}));assert.equal(info.name,'Duet');assert.equal(info.packaged,true);assert.equal(info.version,'0.2.0');
    assert.equal(await page.locator('[data-mode="builders"]').count(),1);assert.equal(await page.locator('[data-view="checkpoints"]').count(),1);
    assert.equal(r.value.settings.routingPolicy,'learned');
    await page.screenshot({path:path.resolve(__dirname,'../artifacts/duet-0.2-desktop.png'),fullPage:true});
    fs.writeFileSync(path.resolve(__dirname,'../artifacts/packaged-qa.json'),JSON.stringify({passed:true,...info,connections:{codex:auth.value.codex.ready,claude:auth.value.claude.ready}},null,2));
    console.log('Installed Duet.app passed packaged launch and both account checks.');
  }finally{await app.close();fs.rmSync(temp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
