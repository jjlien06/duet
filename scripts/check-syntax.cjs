const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
for (const dir of ['src','ui','scripts','test']) for (const file of fs.readdirSync(dir)) {
  if (!/\.(cjs|js)$/.test(file)) continue;
  const target=path.join(dir,file),result=spawnSync(process.execPath,['--check',target],{stdio:'inherit'});
  if(result.status!==0)process.exit(result.status||1);
}
console.log('All JavaScript syntax checks passed.');
