/** Full-script update-channel regressions. No function-source extraction or invented package state. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, existsSync } from 'node:fs'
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
  const paths=[]
  const server=createServer((req,res)=>{
    paths.push(req.url)
    const data=req.url==='/manifest.txt'?body:artifacts.get(req.url.slice(1))
    if(typeof data==='function'){data(res);return}
    res.writeHead(req.url==='/manifest.txt'?status:data?200:404);res.end(data)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  return{base:'http://127.0.0.1:'+server.address().port,requests:()=>paths.length,paths}
}
async function install(runtime,f,base,offline=false,stream=false,extra=[],dryRun=true){
  const args=runtime==='bash'?[...(stream?['-s','--']:[join(f.kit,f.name)]),'--root='+f.root,'--base='+base,'--dry-run',...(offline?['--offline']:[])]:stream?['-NoProfile','-Command','& ([scriptblock]::Create([Console]::In.ReadToEnd().TrimStart([char]65279))) -Root $env:CASE_ROOT -Base $env:CASE_BASE -DryRun']:['-NoProfile','-File',join(f.kit,f.name),'-Root',f.root,'-Base',base,...(dryRun?['-DryRun']:[]),...(offline?['-Offline']:[])]
  args.push(...extra)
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
test('PowerShell uses a configured mirror when primary manifest returns 503', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell')
  const primary=await channel(t,'unavailable',503)
  const mirror=await channel(t,f.manifests['1.2.4'])
  const result=await install('powershell',f,primary.base,false,false,['-MirrorBase',mirror.base])
  const output=result.stdout+result.stderr
  assert.equal(result.code,0,output)
  assert.match(output,/primary.*HTTP 503/i)
  assert.equal(mirror.requests(),1)
})

test('PowerShell keeps a mirror whose path differs from the primary only by case', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'),requests=[]
  // Один хост: /base отдаёт 404, /Base — валидный выпуск. Дедупликация не должна их схлопнуть.
  const server=createServer((req,res)=>{requests.push(req.url);if(req.url==='/Base/manifest.txt'){res.writeHead(200);res.end(f.manifests['1.2.4'])}else{res.writeHead(404);res.end('missing')}})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()})
  const origin='http://127.0.0.1:'+server.address().port
  const result=await install('powershell',f,origin+'/base',false,false,['-MirrorBase',origin+'/Base'])
  assert.equal(result.code,0,result.stdout+result.stderr)
  assert.match(result.stdout,/HTTP 404/)
  assert.ok(requests.includes('/Base/manifest.txt'),requests.join(','))
})

test('PowerShell does not contact mirror when the primary manifest is valid', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'),primary=await channel(t,f.manifests['1.2.4']),mirror=await channel(t,f.manifests['1.2.3'])
  const result=await install('powershell',f,primary.base,false,false,['-MirrorBase',mirror.base])
  assert.equal(result.code,0,result.stdout+result.stderr)
  assert.equal(primary.requests(),1)
  assert.equal(mirror.requests(),0)
})

test('PowerShell tries the mirror after a malformed primary manifest', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'),primary=await channel(t,'invalid manifest'),mirror=await channel(t,f.manifests['1.2.4'])
  const result=await install('powershell',f,primary.base,false,false,['-MirrorBase',mirror.base])
  assert.equal(result.code,0,result.stdout+result.stderr)
  assert.match(result.stdout,/primary.*invalid manifest line/i)
  assert.equal(mirror.requests(),1)
})

test('PowerShell reports an invalid primary URL and still tries its mirror', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'), mirror=await channel(t,f.manifests['1.2.4'])
  const result=await install('powershell',f,'not-a-url',false,false,['-MirrorBase',mirror.base])
  assert.equal(result.code,0,result.stdout+result.stderr)
  assert.match(result.stdout,/primary.*invalid download URL/i)
  assert.equal(mirror.requests(),1)
})

test('PowerShell reports both manifest source failures without a local kit', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'), primary=await channel(t,'unavailable',503), mirror=await channel(t,'gone',404)
  const result=await install('powershell',f,primary.base,false,false,['-MirrorBase',mirror.base])
  const output=result.stdout+result.stderr
  assert.notEqual(result.code,0)
  assert.match(output,/primary.*HTTP 503/i)
  assert.match(output,/mirror.*HTTP 404/i)
})

test('PowerShell discards a corrupted primary archive and caches only verified mirror bytes', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'), archive='verme-gate-1.2.4.tar.gz'
  const gate=readFileSync(join(f.kit,archive)), updater=readFileSync(join(f.kit,f.updaterArchive))
  writeFileSync(join(f.kit,archive),'corrupt local kit archive');rmSync(join(f.kit,f.updaterArchive))
  const primary=await channel(t,f.manifests['1.2.4'],200,new Map([[archive,'wrong'],[f.updaterArchive,updater]]))
  const mirror=await channel(t,f.manifests['1.2.4'],200,new Map([[archive,gate]]))
  const script=join(f.kit,f.name)
  // Stop after both archive caches are written, before runtime installation.
  writeFileSync(script,readFileSync(script,'utf8').replace('            Begin-Transaction\n            Ensure-Node',"            throw 'test: archive stage complete'\n            Ensure-Node"))
  const result=await install('powershell',f,primary.base,false,false,['-MirrorBase',mirror.base],false)
  const output=result.stdout+result.stderr
  assert.match(output,/SHA256 mismatch in .*kit.*verme-gate-/i)
  assert.match(output,/primary.*SHA256 mismatch/i)
  assert.match(output,/test: archive stage complete/)
  assert.deepEqual(mirror.paths,['/'+archive])
  assert.deepEqual(readFileSync(join(f.root,'releases','1.2.4',archive)),gate)
})

test('PowerShell replaces a corrupted Node cache only with a verified mirror ZIP', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'), nodeArchive='node-v24.14.1-win-x64.zip'
  const verified='a fixture body intentionally invalid as a ZIP'
  const nodePrimary=await channel(t,'',200,new Map([[nodeArchive,'wrong primary bytes']]))
  const nodeMirror=await channel(t,'',200,new Map([[nodeArchive,verified]]))
  const manifest=f.manifests['1.2.4']
    .replace(/^node.win-x64.url=.*$/m,'node.win-x64.url='+nodePrimary.base+'/'+nodeArchive)
    .replace(/^node.win-x64.sha256=.*$/m,'node.win-x64.sha256='+sha(verified))
    .replace(/^node.win-x64.mirror=.*\n/m,'')+'node.win-x64.mirror='+nodeMirror.base+'/'+nodeArchive+'\n'
  const channelServer=await channel(t,manifest)
  mkdirSync(join(f.root,'cache'));writeFileSync(join(f.root,'cache',nodeArchive),'old bad cache')
  const result=await install('powershell',f,channelServer.base,false,false,[],false)
  assert.notEqual(result.code,0,'invalid fixture ZIP cannot be activated')
  assert.match(result.stdout+result.stderr,/cached Node ZIP failed SHA256/)
  assert.deepEqual(nodePrimary.paths,['/'+nodeArchive]);assert.deepEqual(nodeMirror.paths,['/'+nodeArchive])
  assert.equal(readFileSync(join(f.root,'cache',nodeArchive),'utf8'),verified)
  assert.ok(!existsSync(join(f.root,'manifest.txt')))
})

for(const [name,expected,handler] of [
  ['incomplete body','idle timeout',res=>{res.writeHead(200,{'Content-Length':'300'});res.write('partial')}],
  ['slow trickle','deadline exceeded',res=>{res.writeHead(200);res.write('a');const ticker=setInterval(()=>res.write('b'),70);res.once('close',()=>clearInterval(ticker))}],
]) test('PowerShell stops a download with '+name+' and uses the mirror', {skip:!hasPwsh},async t=>{
  const f=fixture(t,'powershell'),primary=await channel(t,handler),mirror=await channel(t,f.manifests['1.2.4'])
  const script=join(f.kit,f.name)
  writeFileSync(script,readFileSync(script,'utf8').replace('[int]$DeadlineMs = 120000, [int]$IdleMs = 20000','[int]$DeadlineMs = 1200, [int]$IdleMs = 700'))
  const result=await install('powershell',f,primary.base,false,false,['-MirrorBase',mirror.base])
  const output=result.stdout+result.stderr
  assert.equal(result.code,0,output)
  assert.match(output,new RegExp('primary.*'+expected,'i'))
  assert.equal(mirror.requests(),1)
  assert.ok(!existsSync(join(f.root,'manifest.txt')),'dry run must not publish the manifest')
})

test('entire PowerShell installer parses', {skip:!hasPwsh},()=>{
  const script='$t=$null;$e=$null;[System.Management.Automation.Language.Parser]::ParseFile(\''+join(portable,'install.ps1').replaceAll("'","''")+'\',[ref]$t,[ref]$e)|Out-Null;if($e.Count){throw ($e|Out-String)}'
  const r=spawnSync(pwsh,['-NoProfile','-Command',script],{encoding:'utf8',timeout:15000});assert.equal(r.status,0,r.stderr)
})
