/** Full-script update-channel regressions. No function-source extraction or invented package state. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
const portable=fileURLToPath(new URL('../portable/',import.meta.url))
const template=readFileSync(new URL('./fixtures/installer-manifest.txt',import.meta.url),'utf8')
const pwsh=process.env.PWSH || 'pwsh'
const hasPwsh=spawnSync(pwsh,['-NoProfile','-Command','exit 0']).status===0
const sha=value=>createHash('sha256').update(value).digest('hex')
function fixture(t,runtime){
  const dir=mkdtempSync(join(tmpdir(),'verme-update-channel-')); t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const kit=join(dir,'kit'), root=join(dir,'root'), home=join(dir,'user')
  for(const p of [kit,root,home,join(kit,'package')])mkdirSync(p,{recursive:true})
  const name=runtime==='bash'?'install.sh':'install.ps1';copyFileSync(join(portable,name),join(kit,name))
  // Второй архив комплекта: без него невалиден ни один manifest по новому контракту.
  const updaterVersion='0.3.3', updaterArchive='verme-updater-'+updaterVersion+'.tar.gz'
  writeFileSync(join(kit,updaterArchive),'updater fixture archive bytes')
  const updaterSha=sha(readFileSync(join(kit,updaterArchive)))
  const manifests={}
  for(const version of ['1.2.3','1.2.4']){
    const archive='verme-gate-'+version+'.tar.gz'
    writeFileSync(join(kit,'package/package.json'),JSON.stringify({name:'verme-gate',version,main:'index.js'}))
    writeFileSync(join(kit,'package/index.js'),'export const ok=true\n')
    const packed=spawnSync('tar',['-czf',join(kit,archive),'package'],{cwd:kit,encoding:'utf8'});assert.equal(packed.status,0,packed.stderr)
    manifests[version]=template.replace(/^plugin.version=.*$/m,'plugin.version='+version).replace(/^plugin.file=.*$/m,'plugin.file='+archive).replace(/^plugin.sha256=.*$/m,'plugin.sha256='+sha(readFileSync(join(kit,archive))))
      .replace(/^updater.version=.*$/m,'updater.version='+updaterVersion)
      .replace(/^updater.file=.*$/m,'updater.file='+updaterArchive)
      .replace(/^updater.sha256=.*$/m,'updater.sha256='+updaterSha)
  }
  return{dir,kit,root,home,name,manifests,updaterArchive}
}
async function channel(t,body,status=200,artifacts=new Map()){
  let requests=0
  const server=createServer((req,res)=>{requests++;if(req.url!=='/manifest.txt'){const data=artifacts.get(req.url.slice(1));res.writeHead(data?200:404);res.end(data);return}res.writeHead(status);res.end(body)})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  return{base:'http://127.0.0.1:'+server.address().port,requests:()=>requests}
}
async function install(runtime,f,base,offline=false,stream=false){
  const args=runtime==='bash'?[...(stream?['-s','--']:[join(f.kit,f.name)]),'--root='+f.root,'--base='+base,'--dry-run',...(offline?['--offline']:[])]:stream?['-NoProfile','-Command','& ([scriptblock]::Create([Console]::In.ReadToEnd().TrimStart([char]65279))) -Root $env:CASE_ROOT -Base $env:CASE_BASE -DryRun']:['-NoProfile','-File',join(f.kit,f.name),'-Root',f.root,'-Base',base,'-DryRun',...(offline?['-Offline']:[])]
  const child=spawn(runtime==='bash'?'bash':pwsh,args,{cwd:f.home,detached:true,stdio:[stream?'pipe':'ignore','pipe','pipe'],env:{PATH:process.env.PATH,HOME:f.home,USERPROFILE:f.home,LOCALAPPDATA:f.home,DSH_HOME:join(f.dir,'unused'),TMPDIR:f.dir,CASE_ROOT:f.root,CASE_BASE:base}})
  if(stream){child.stdin.on('error',error=>{if(error.code!=='EPIPE')console.error(error)});child.stdin.end(readFileSync(join(f.kit,f.name)))}
  let stdout='',stderr='',timedOut=false;child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c)
  const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL')}catch{}},30000)
  const result=await new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));clearTimeout(timer)
  assert.equal(timedOut,false,'installer deadline exceeded\n'+stdout+stderr)
  return{...result,stdout,stderr}
}
for(const runtime of ['bash','powershell']){
  const options={skip:runtime==='powershell'&&!hasPwsh}
  test(runtime+' streamed installer works without a script filename or neighbouring kit',options,async t=>{
    const f=fixture(t,runtime),archive='verme-gate-1.2.4.tar.gz'
    // Потоковый запуск не видит каталог кита: оба архива приходят с канала.
    const s=await channel(t,f.manifests['1.2.4'],200,new Map([[archive,readFileSync(join(f.kit,archive))],[f.updaterArchive,readFileSync(join(f.kit,f.updaterArchive))]]))
    const result=await install(runtime,f,s.base,false,true)
    assert.equal(result.code,0,result.stdout+result.stderr);assert.ok(s.requests()>0)
  })
  test(runtime+' ordinary install prefers valid published manifest over stale invalid kit',options,async t=>{
    const f=fixture(t,runtime);writeFileSync(join(f.kit,'manifest.txt'),f.manifests['1.2.3'].replace(/^plugin.sha256=.*$/m,'plugin.sha256='))
    const s=await channel(t,f.manifests['1.2.4']);const result=await install(runtime,f,s.base)
    assert.equal(result.code,0,result.stdout+result.stderr);assert.ok(s.requests()>0)
  })
  test(runtime+' network failure uses validated local manifest with warning',options,async t=>{
    const f=fixture(t,runtime);writeFileSync(join(f.kit,'manifest.txt'),f.manifests['1.2.3'])
    const s=await channel(t,'unavailable',503);const result=await install(runtime,f,s.base)
    assert.equal(result.code,0,result.stdout+result.stderr);assert.ok(s.requests()>0);assert.match(result.stdout+result.stderr,/fallback|локаль|local|network|сеть|не удалось|не смог/i)
  })
  test(runtime+' offline manifest handling makes zero requests',options,async t=>{
    const f=fixture(t,runtime);writeFileSync(join(f.kit,'manifest.txt'),f.manifests['1.2.3'])
    const s=await channel(t,f.manifests['1.2.4']);const result=await install(runtime,f,s.base,true)
    assert.equal(result.code,0,result.stdout+result.stderr);assert.equal(s.requests(),0)
  })
  test(runtime+' malformed published manifest cannot overwrite cached valid metadata',options,async t=>{
    const f=fixture(t,runtime),old=f.manifests['1.2.3'];writeFileSync(join(f.kit,'manifest.txt'),old);writeFileSync(join(f.root,'manifest.txt'),old)
    const s=await channel(t,'plugin.version=../../escape\nplugin.file=keep.txt\n');const result=await install(runtime,f,s.base)
    assert.notEqual(result.code,0,result.stdout+result.stderr);assert.equal(readFileSync(join(f.root,'manifest.txt'),'utf8'),old)
  })
}
test('entire PowerShell installer parses', {skip:!hasPwsh},()=>{
  const script='$t=$null;$e=$null;[System.Management.Automation.Language.Parser]::ParseFile(\''+join(portable,'install.ps1').replaceAll("'","''")+'\',[ref]$t,[ref]$e)|Out-Null;if($e.Count){throw ($e|Out-String)}'
  const r=spawnSync(pwsh,['-NoProfile','-Command',script],{encoding:'utf8',timeout:15000});assert.equal(r.status,0,r.stderr)
})
