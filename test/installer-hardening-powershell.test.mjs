import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, existsSync, statSync, lstatSync, readlinkSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'

const source = resolve(new URL('../portable/install.ps1', import.meta.url).pathname)
const pwsh = process.env.PWSH || 'pwsh'
const available = spawnSync(pwsh, ['-NoProfile', '-Command', 'exit 0']).status === 0
const q = s => "'" + s.replaceAll("'", "''") + "'"
const sha = s => createHash('sha256').update(s).digest('hex')
const UPDATER_VERSION = '0.3.3'
const GATE_ARCHIVE = 'archive'
// The kit now carries two archives. The updater entry must be a real gzip+USTAR
// tarball (package/package.json + package/index.js): its sha256 is what the
// installer verifies, exactly as for the gate archive.
function tarGz(entries) {
  const parts = []
  for (const [name, text] of entries) {
    const data = Buffer.from(text)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116)
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136)
    header.write('        ', 148); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263)
    let sum = 0; for (const byte of header) sum += byte
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    parts.push(header, data, Buffer.alloc((512 - data.length % 512) % 512))
  }
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts))
}
const UPDATER_ARCHIVE = tarGz([
  ['package/package.json', JSON.stringify({ name: 'verme-updater', version: UPDATER_VERSION, main: 'index.js' }) + '\n'],
  ['package/index.js', 'export const updater = true\n'],
])
const UPDATER_SHA = sha(UPDATER_ARCHIVE)
// The mock dsh log is the only evidence of which plugin was actually installed.
function calls(f) {
  const file = join(f.root, 'calls')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}
function adds(f, name) {
  return calls(f).filter(args => args.includes('add') && args.some(arg => arg && String(arg).split(/[\\/]/).pop().startsWith(name + '-')))
}
function removes(f) {
  return calls(f).filter(args => args.includes('remove')).map(args => args[args.indexOf('remove') + 1])
}
function sandbox(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'vg-powershell-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
function run(dir, text, env = {}) {
  const script = join(dir, 'probe.ps1')
  writeFileSync(script, '$ErrorActionPreference="Stop"\n' + text)
  return spawnSync(pwsh, ['-NoProfile', '-File', script], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } })
}
function helpers(dir, text, env) {
  return run(dir, '$t=$null; $e=$null; $a=[System.Management.Automation.Language.Parser]::ParseFile(' + q(source) + ',[ref]$t,[ref]$e); if($e.Count){throw ($e|Out-String)}; $a.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] } | ForEach-Object { Invoke-Expression $_.Extent.Text }\n' + text, env)
}
function ok(r) { assert.equal(r.status, 0, r.stdout + r.stderr + (r.error || '')) }
const psTest = (name, fn) => test('PowerShell hardening: ' + name, { skip: !available }, fn)
function manifest(version = '0.4.4', overrides = {}) {
  return Object.entries({ installer: '5', 'plugin.version': version, 'plugin.file': 'verme-gate-' + version + '.tar.gz', 'plugin.sha256': sha(GATE_ARCHIVE), 'updater.version': UPDATER_VERSION, 'updater.file': 'verme-updater-' + UPDATER_VERSION + '.tar.gz', 'updater.sha256': UPDATER_SHA, 'node.version': process.versions.node, 'node.win-x64.url': 'https://invalid.example/node-v' + process.versions.node + '-win-x64.zip', 'node.win-x64.sha256': 'a'.repeat(64), 'node.win-x64.kind': 'zip', 'pnpm.version': '10.33.2', 'pnpm.package': 'pnpm', 'dsh.version': '0.2.1-rc.2', 'dsh.package': '@deepseek-ai/dsh', ...overrides }).map(([k,v]) => k + '=' + v).join('\n') + '\n'
}
function fixture(dir, overrides = {}) {
  const root = join(dir, 'root пробел'); const kit = join(dir, 'kit'); const home = join(dir, 'home')
  mkdirSync(root); mkdirSync(kit); mkdirSync(home)
  const installer = join(kit, 'install.ps1'); writeFileSync(installer, readFileSync(source))
  writeFileSync(join(kit, 'manifest.txt'), manifest('0.4.4', overrides))
  writeFileSync(join(kit, 'verme-gate-0.4.4.tar.gz'), GATE_ARCHIVE)
  writeFileSync(join(kit, 'verme-updater-' + UPDATER_VERSION + '.tar.gz'), UPDATER_ARCHIVE)
  const profile = join(home, 'profiles/web'); mkdirSync(join(profile, 'node_modules/verme-gate'), { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['other', 'verme-gate'] } }, dependencies: { 'verme-gate': 'old' } }))
  writeFileSync(join(profile, 'node_modules/verme-gate/package.json'), '{"version":"0.4.3"}')
  writeFileSync(join(profile, 'node_modules/verme-gate/index.js'), 'previous entrypoint')
  writeFileSync(join(profile, '.secret-fixture'), 'synthetic private profile data')
  mkdirSync(join(root, 'bin')); writeFileSync(join(root, 'bin/verme-gate.cmd'), 'old launcher')
  writeFileSync(join(root, 'verme-gate.state'), 'confirmed previous state')
  const nodeDir = join(root, 'tools/node/current'); mkdirSync(nodeDir, { recursive: true }); symlinkSync(process.execPath, join(nodeDir, 'node.exe'))
  const pnpmDir = join(root, 'tools/pnpm/10.33.2/node_modules/pnpm/bin'); mkdirSync(pnpmDir, { recursive: true })
  writeFileSync(join(pnpmDir, 'pnpm.cjs'), 'console.log("10.33.2")'); writeFileSync(join(pnpmDir, '../package.json'), '{"version":"10.33.2"}')
  const dshDir = join(root, 'tools/dsh/current/node_modules/@deepseek-ai/dsh/lib'); mkdirSync(dshDir, { recursive: true })
  writeFileSync(join(dshDir, '../package.json'), '{"version":"0.2.1-rc.2"}')
  // A real process performs partial writes before returning an error or serving invalid activation.
  writeFileSync(join(dshDir, 'bin.js'), String.raw`
const fs=require('fs'), path=require('path'), http=require('http');
const a=process.argv.slice(2), p=path.join(process.env.DSH_HOME,'profiles/web'), MODE=process.env.VG_MODE||'';
const pkgFile=path.join(p,'package.json');
function profile(){ if(!fs.existsSync(pkgFile)) return {dsh:{profile:{bundles:[]}}}; return JSON.parse(fs.readFileSync(pkgFile)) }
function save(m){ fs.writeFileSync(pkgFile,JSON.stringify(m)) }
function target(verb){ const i=a.indexOf(verb); const arg=i>=0&&i+1<a.length?a[i+1]:''; const base=path.basename(arg); const m=/^(verme-gate|verme-updater)-((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))\.tar\.gz$/.exec(base); return m?{name:m[1],version:m[2],archive:arg}:{name:base,version:null,archive:arg} }
if(a.includes('--version')) {console.log('0.2.1-rc.2'); process.exit(0)}
if(a.includes('plugin')) {
 fs.appendFileSync(process.env.VG_CALLS, JSON.stringify(a)+'\n');
 const verb=a.includes('add')?'add':(a.includes('remove')?'remove':null), t=target(verb), dir=path.join(p,'node_modules',t.name);
 if(verb==='remove') {
  if(MODE==='remove-noeffect') process.exit(0);
  if(MODE==='partial') process.exit(7);
  fs.rmSync(dir,{recursive:true,force:true});
  const m=profile(); m.dsh=m.dsh||{}; m.dsh.profile=m.dsh.profile||{}; m.dsh.profile.bundles=(m.dsh.profile.bundles||[]).filter(v=>v!==t.name);
  for(const section of ['dependencies','devDependencies','optionalDependencies']) if(m[section]) delete m[section][t.name];
  save(m); process.exit(0);
 }
 if(MODE==='updater-add-fail'&&t.name==='verme-updater') { fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:t.name,version:t.version})); process.exit(7) }
 fs.mkdirSync(dir,{recursive:true});
 const version=MODE==='updater-wrong-version'&&t.name==='verme-updater'?'0.3.2':t.version;
 fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:t.name,version:version,main:'index.js'}));
 if(!(MODE==='updater-no-entrypoint'&&t.name==='verme-updater')) fs.writeFileSync(path.join(dir,'index.js'),t.name==='verme-gate'?'new entrypoint':'new updater entrypoint');
 const m=profile(); m.dsh=m.dsh||{}; m.dsh.profile=m.dsh.profile||{}; const list=Array.isArray(m.dsh.profile.bundles)?m.dsh.profile.bundles:[];
 if(!(MODE==='updater-inactive'&&t.name==='verme-updater')&&!list.includes(t.name)) list.push(t.name);
 m.dsh.profile.bundles=list; m.dependencies=m.dependencies||{}; m.dependencies[t.name]='file:'+t.archive; save(m);
 if(MODE==='hang') { fs.writeFileSync(process.env.VG_CALLS+'.pid',String(process.pid));setInterval(()=>{},1000) }
 else process.exit(MODE==='partial'?7:0);
}
if(a[0]==='web'&&a.includes('--profile')) { console.error('select a profile only once');process.exit(7) }
if(a.includes('--host')) {
 const port=Number(a[a.indexOf('--port')+1]);
 http.createServer((req,res)=>{
  res.setHeader('content-type','application/json');
  if(req.url.includes('/verme-updater/api/health')) { if(MODE==='updater-health') { res.statusCode=500 } res.end(JSON.stringify({status:MODE==='updater-health'?'down':'ok'})); return }
  if(req.url.includes('/api/state')) { res.end(JSON.stringify({plugin:{version:MODE==='wrong-version'?'0.4.3':'0.4.4'},phase:'ready',dsh:{ok:MODE!=='incompatible'}})); return }
  res.end('{}')
 }).listen(port,'127.0.0.1',()=>console.log('token=fixture-token'));
}
`)
  return { root, kit, home, profile, installer }
}
function install(f, args = [], mode = 'partial') {
  return spawnSync(pwsh, ['-NoProfile', '-File', f.installer, '-Root', f.root, '-DshHome', f.home, '-Offline', ...args], { encoding: 'utf8', timeout: 30000, env: { ...process.env, USERPROFILE: f.home, HOME: f.home, VG_CALLS: join(f.root, 'calls'), VG_MODE: mode } })
}
function previous(f) {
  assert.equal(readFileSync(join(f.profile, 'node_modules/verme-gate/package.json'), 'utf8'), '{"version":"0.4.3"}')
  assert.equal(readFileSync(join(f.profile, 'node_modules/verme-gate/index.js'), 'utf8'), 'previous entrypoint')
  // A failed install must not leave half of the kit behind: the updater was never installed before it.
  assert.equal(existsSync(join(f.profile, 'node_modules/verme-updater')), false, 'rollback left verme-updater behind')
  const pkg = JSON.parse(readFileSync(join(f.profile, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, ['other', 'verme-gate'], 'rollback changed the activated bundles')
  assert.deepEqual(pkg.dependencies, { 'verme-gate': 'old' }, 'rollback changed the declared dependencies')
  assert.equal(readFileSync(join(f.profile, '.secret-fixture'), 'utf8'), 'synthetic private profile data')
  assert.equal(readFileSync(join(f.root, 'verme-gate.state'), 'utf8'), 'confirmed previous state')
  assert.equal(readFileSync(join(f.root, 'bin/verme-gate.cmd'), 'utf8'), 'old launcher')
}
psTest('npm passes spec, offline and all argv to an actual Start-Process child', () => sandbox(dir => {
  const n=join(dir,'node space кир'); mkdirSync(join(n,'node_modules/npm/bin'),{recursive:true}); symlinkSync(process.execPath,join(n,'node.exe'))
  const out=join(dir,'argv.json'); writeFileSync(join(n,'node_modules/npm/bin/npm-cli.js'),'require("fs").writeFileSync(process.env.VG_ARGV,JSON.stringify(process.argv.slice(2)))')
  ok(helpers(dir, '$Root='+q(dir)+'; $Offline=$true; $r=Invoke-NpmOnce '+q(n)+' '+q(join(dir,'prefix space кир'))+' "pnpm@10.33.2" '+q(join(dir,'npm.log'))+'; if(-not $r.Ok){throw "npm failed"}', { VG_ARGV: out }))
  const argv=JSON.parse(readFileSync(out)); assert.ok(argv.includes('pnpm@10.33.2'),JSON.stringify(argv)); assert.ok(argv.includes('--offline')); assert.ok(argv.includes(join(dir,'prefix space кир')))
}))
psTest('DSH preserves spaces Unicode empty arguments quotes and trailing slash', () => sandbox(dir => {
  const bin=join(dir,'child кир.js'), out=join(dir,'argv.json'); writeFileSync(bin,'require("fs").writeFileSync(process.env.VG_ARGV,JSON.stringify(process.argv.slice(2)))')
  const argv=['plugin','--profile','web','add',join(dir,'space кир','archive.tar.gz'),'', 'a"b', 'trailing\\']
  ok(helpers(dir,'$HomeDir='+q(dir)+'; $ProfileDir='+q(dir)+'; $Tools='+q(dir)+'; $BinDir='+q(dir)+'; $NodeExe='+q(process.execPath)+'; $DshBin='+q(bin)+'; $rc=Invoke-Dsh @('+argv.map(q).join(',')+') '+q(join(dir,'dsh.log'))+'; if($rc -ne 0){throw "child failed"}',{VG_ARGV:out}))
  assert.deepEqual(JSON.parse(readFileSync(out)),argv)
}))
for(const [name,changes] of [ ['traversal',{'plugin.version':'../../sibling','plugin.file':'keep.txt'}], ['missing checksum',{'plugin.sha256':''}], ['wrong archive version',{'plugin.file':'verme-gate-0.4.3.tar.gz'}], ['updater traversal',{'updater.version':'../../sibling','updater.file':'keep.txt'}], ['missing updater checksum',{'updater.sha256':''}], ['wrong updater archive version',{'updater.file':'verme-updater-0.3.2.tar.gz'}], ['wrong updater checksum',{'updater.sha256':'0'.repeat(64)}], ['unsafe runtime',{'dsh.version':'../../elsewhere'}] ]) {
 psTest('complete dry-run rejects '+name+' without deleting existing bytes',()=>sandbox(dir=>{
   const f=fixture(dir,changes); const sibling=join(dir,'sibling');mkdirSync(sibling);writeFileSync(join(sibling,'keep.txt'),'keep')
   const r=install(f,['-DryRun']); assert.notEqual(r.status,0,r.stdout+r.stderr); assert.equal(readFileSync(join(sibling,'keep.txt'),'utf8'),'keep'); previous(f)
 }))
}
psTest('duplicate manifest keys are rejected',()=>sandbox(dir=>{ const f=fixture(dir);writeFileSync(join(f.kit,'manifest.txt'),manifest()+'plugin.version=0.4.3\n');assert.notEqual(install(f,['-DryRun']).status,0);previous(f) }))
psTest('Assert-Sha fails closed without an expected hash',()=>sandbox(dir=>{const r=helpers(dir,'Assert-Sha '+q(join(dir,'absent'))+' "" "fixture"');assert.notEqual(r.status,0)}))
psTest('dry-run never replaces an existing wrong-hash archive',()=>sandbox(dir=>{const f=fixture(dir);const release=join(f.root,'releases/0.4.4');mkdirSync(release,{recursive:true});writeFileSync(join(release,'verme-gate-0.4.4.tar.gz'),'keep');const updaterRelease=join(f.root,'releases/0.3.3');mkdirSync(updaterRelease,{recursive:true});writeFileSync(join(updaterRelease,'verme-updater-0.3.3.tar.gz'),'keep updater');install(f,['-DryRun']);assert.equal(readFileSync(join(release,'verme-gate-0.4.4.tar.gz'),'utf8'),'keep');assert.equal(readFileSync(join(updaterRelease,'verme-updater-0.3.3.tar.gz'),'utf8'),'keep updater');previous(f)}))
psTest('offline dry-run requires the cached updater archive as well',()=>sandbox(dir=>{const f=fixture(dir);rmSync(join(f.kit,'verme-updater-'+UPDATER_VERSION+'.tar.gz'));const r=install(f,['-DryRun']);assert.notEqual(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/offline: updater archive is not cached/,r.stdout+r.stderr);previous(f)}))
psTest('offline dry-run validates both archives from the release cache',()=>sandbox(dir=>{
 const f=fixture(dir);rmSync(join(f.kit,'verme-gate-0.4.4.tar.gz'));rmSync(join(f.kit,'verme-updater-'+UPDATER_VERSION+'.tar.gz'))
 mkdirSync(join(f.root,'releases/0.4.4'),{recursive:true});mkdirSync(join(f.root,'releases/0.3.3'),{recursive:true})
 writeFileSync(join(f.root,'releases/0.4.4/verme-gate-0.4.4.tar.gz'),GATE_ARCHIVE);writeFileSync(join(f.root,'releases/0.3.3/verme-updater-0.3.3.tar.gz'),UPDATER_ARCHIVE)
 const r=install(f,['-DryRun']);ok(r);assert.match(r.stdout,/апдейтер 0\.3\.3/,r.stdout+r.stderr);previous(f)
}))
psTest('partial add nonzero restores profile at the actual update boundary',()=>sandbox(dir=>{
 const f=fixture(dir);const text=readFileSync(source,'utf8');
 const setup='$HomeDir='+q(f.home)+'; $ProfileDir='+q(f.profile)+'; $Profile="web"; $Tools='+q(join(f.root,'tools'))+'; $BinDir='+q(join(f.root,'bin'))+'; $NodeExe='+q(process.execPath)+'; $DshBin='+q(join(f.root,'tools/dsh/current/node_modules/@deepseek-ai/dsh/lib/bin.js'))+'; $PluginVer="0.4.4"; $Tarball="archive"; $Logs='+q(f.root)+'; $Releases='+q(join(f.root,'releases'))+'; $Root='+q(f.root)+'; $TmpDir='+q(f.root)+'; $StateF='+q(join(f.root,'verme-gate.state'))+'; $Repair=$false; $Update=$false; $Offline=$true\n';
 const start=text.indexOf('$InstalledPkg = Join-Path $HomeDir');const end=text.indexOf('Step "Проверка активации"',start);
 const body=text.includes('function Invoke-ProfileChange')?'Invoke-ProfileChange':text.slice(start,end);
 const r=helpers(dir,setup+'$JournalPath=Join-Path $Root "transaction.json"; $ProfileMarker=Join-Path (Split-Path $ProfileDir -Parent) ".verme-gate-web.transaction"\n'+body,{VG_CALLS:join(f.root,'calls'),VG_MODE:'partial'});assert.ok(existsSync(join(f.root,'calls')),r.stdout+r.stderr);assert.notEqual(r.status,0,r.stdout+r.stderr);previous(f)
}))
for(const mode of ['partial','wrong-version','incompatible']) psTest('failed update restores full profile and activation: '+mode,()=>sandbox(dir=>{const f=fixture(dir);const r=install(f,[],mode);assert.notEqual(r.status,0,r.stdout+r.stderr);assert.ok(existsSync(join(f.root,'calls')),r.stdout+r.stderr);if(mode==='wrong-version') assert.match(r.stdout,/activation verdict failed/,r.stdout+r.stderr);if(mode==='incompatible') assert.match(r.stdout,/compatibility check failed/,r.stdout+r.stderr);if(mode!=='partial') assert.equal(adds(f,'verme-updater').length,1,'updater was not installed before activation check: '+r.stdout);previous(f)}))
psTest('failed uninstall preserves state launchers and previous profile',()=>sandbox(dir=>{const f=fixture(dir);const r=install(f,['-Uninstall']);assert.notEqual(r.status,0,r.stdout+r.stderr);previous(f)}))
psTest('managed releases symlink cannot redirect writes',()=>sandbox(dir=>{const f=fixture(dir);const outside=join(dir,'outside');mkdirSync(outside);symlinkSync(outside,join(f.root,'releases'));const r=install(f,['-DryRun']);assert.notEqual(r.status,0,r.stdout+r.stderr);assert.equal(existsSync(join(outside,'0.4.4')),false)}))
psTest('Set-Current preserves old link when replacement target is absent',()=>sandbox(dir=>{mkdirSync(join(dir,'tools/node/1.0.0'),{recursive:true});symlinkSync(join(dir,'tools/node/1.0.0'),join(dir,'tools/node/current'));const r=helpers(dir,'$Tools='+q(join(dir,'tools'))+'; Set-Current node 2.0.0');assert.notEqual(r.status,0);assert.ok(existsSync(join(dir,'tools/node/current')))}))
psTest('actual Get-Remote failure falls back to a valid local manifest', async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-powershell-http-')); const server=createServer((req,res)=>{res.writeHead(503);res.end('unavailable')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
 try {const f=fixture(dir);const base='http://127.0.0.1:'+server.address().port;const {spawn}=await import('node:child_process');const r=await new Promise(resolve=>{const p=spawn(pwsh,['-NoProfile','-File',f.installer,'-Root',f.root,'-DshHome',f.home,'-DryRun','-Base',base],{env:{...process.env,USERPROFILE:f.home,HOME:f.home}});let out='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>out+=b);p.on('close',status=>resolve({status,stdout:out,stderr:''}))});ok(r);assert.match(r.stdout,/локаль|fallback/i);previous(f)} finally {await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true})}
})

function spawnResult(file, argv, env) {
  const p = spawn(file, argv, { env: { ...process.env, ...env } }); let stdout='', stderr=''
  p.stdout.on('data', b=>stdout+=b);p.stderr.on('data',b=>stderr+=b)
  const result = new Promise(resolve=>p.on('close',(status,signal)=>resolve({status,signal,stdout,stderr})))
  return { p, result }
}
async function until(predicate) {
  const deadline=Date.now()+10000
  while(!predicate()) { if(Date.now()>deadline) throw new Error('fixture did not reach boundary');await new Promise(r=>setTimeout(r,25)) }
}
function isLive(pid) { try {process.kill(pid,0);if(process.platform==='linux'&&readFileSync('/proc/'+pid+'/stat','utf8').split(' ')[2]==='Z')return false;return true} catch{return false} }
function txSetup(f) {
 return '$Root='+q(f.root)+'; $ProfileDir='+q(f.profile)+'; $BinDir='+q(join(f.root,'bin'))+'; $StateF='+q(join(f.root,'verme-gate.state'))+'; $JournalPath=Join-Path $Root "transaction.json"; $ProfileMarker=Join-Path (Split-Path $ProfileDir -Parent) ".verme-gate-web.transaction";\n'
}
psTest('successful ordinary update repeats without reinstall or downgrade',()=>sandbox(dir=>{
 const f=fixture(dir);ok(install(f,[],'good'));assert.equal(readFileSync(join(f.profile,'node_modules/verme-gate/index.js'),'utf8'),'new entrypoint')
 assert.equal(adds(f,'verme-gate').length,1);assert.equal(adds(f,'verme-updater').length,1)
 ok(install(f,[],'good'));assert.equal(calls(f).length,2,'repeat run added or removed a plugin: '+JSON.stringify(calls(f)))
 writeFileSync(join(f.kit,'manifest.txt'),manifest('0.4.3'));writeFileSync(join(f.kit,'verme-gate-0.4.3.tar.gz'),'archive');ok(install(f,[],'good'))
 assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-gate/package.json'))).version,'0.4.4');assert.equal(calls(f).length,2,'downgrade run touched the profile: '+JSON.stringify(calls(f)))
}))
psTest('fresh partial add removes only the newly created profile',()=>sandbox(dir=>{
 const f=fixture(dir);rmSync(f.profile,{recursive:true});const sessions=join(f.home,'sessions');mkdirSync(sessions);writeFileSync(join(sessions,'keep'),'session')
 const r=install(f);assert.notEqual(r.status,0);assert.match(r.stdout,/plugin add failed/);assert.equal(existsSync(f.profile),false);assert.equal(readFileSync(join(sessions,'keep'),'utf8'),'session')
}))
psTest('successful uninstall confirms package and activation absence',()=>sandbox(dir=>{
 const f=fixture(dir);ok(install(f,['-Uninstall'],'remove-good'));assert.equal(existsSync(join(f.profile,'node_modules/verme-gate')),false);assert.deepEqual(JSON.parse(readFileSync(join(f.profile,'package.json'))).dsh.profile.bundles,['other']);assert.equal(existsSync(join(f.root,'verme-gate.state')),false);assert.equal(existsSync(join(f.root,'bin/verme-gate.cmd')),false)
 assert.deepEqual(removes(f),['verme-updater','verme-gate'],'uninstall must remove the updater before the gate')
}))
psTest('failed final launcher write rolls back package and earlier launcher writes',()=>sandbox(dir=>{
 const f=fixture(dir);mkdirSync(join(f.root,'bin/dsh.cmd'));const r=install(f,[],'good');assert.notEqual(r.status,0);assert.match(r.stdout,/activation confirmed/,r.stdout+r.stderr);previous(f)
}))
psTest('install caches and activates both plugins and records the updater in state',()=>sandbox(dir=>{
 const f=fixture(dir);const r=install(f,[],'good');ok(r)
 assert.equal(sha(readFileSync(join(f.root,'releases/0.4.4/verme-gate-0.4.4.tar.gz'))),sha(GATE_ARCHIVE))
 assert.equal(sha(readFileSync(join(f.root,'releases/0.3.3/verme-updater-0.3.3.tar.gz'))),UPDATER_SHA)
 const gateAdds=adds(f,'verme-gate'),updaterAdds=adds(f,'verme-updater')
 assert.equal(gateAdds.length,1,r.stdout);assert.equal(updaterAdds.length,1,r.stdout)
 assert.ok(gateAdds[0].some(arg=>String(arg).includes(join('releases','0.4.4','verme-gate-0.4.4.tar.gz'))),JSON.stringify(gateAdds))
 assert.ok(updaterAdds[0].some(arg=>String(arg).includes(join('releases','0.3.3','verme-updater-0.3.3.tar.gz'))),JSON.stringify(updaterAdds)+r.stdout)
 assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-updater/package.json'))).version,'0.3.3')
 assert.equal(readFileSync(join(f.profile,'node_modules/verme-updater/index.js'),'utf8'),'new updater entrypoint')
 const pkg=JSON.parse(readFileSync(join(f.profile,'package.json')))
 assert.ok(pkg.dsh.profile.bundles.includes('verme-updater'),'updater is not activated')
 assert.ok(String(pkg.dependencies['verme-updater']).endsWith('verme-updater-0.3.3.tar.gz'),JSON.stringify(pkg.dependencies))
 const state=readFileSync(join(f.root,'verme-gate.state'),'utf8')
 assert.match(state,/^PLUGIN=0\.4\.4$/m);assert.match(state,/^UPDATER=0\.3\.3$/m)
 assert.match(r.stdout,/апдейтер verme-updater@0\.3\.3/)
 assert.match(r.stdout,/verme-updater\/api\/health HTTP 200/)
}))
psTest('updater downgrade is refused and a newer local updater is kept',()=>sandbox(dir=>{
 const f=fixture(dir);ok(install(f,[],'good'))
 writeFileSync(join(f.profile,'node_modules/verme-updater/package.json'),JSON.stringify({name:'verme-updater',version:'0.3.4',main:'index.js'}))
 const r=install(f,[],'good');ok(r)
 assert.equal(adds(f,'verme-updater').length,1,'downgrade reinstalled the updater: '+JSON.stringify(calls(f)))
 assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-updater/package.json'))).version,'0.3.4')
 assert.match(r.stdout,/понижение запрещено/)
 assert.match(readFileSync(join(f.root,'verme-gate.state'),'utf8'),/^UPDATER=0\.3\.4$/m)
}))
psTest('inactive updater dependency is removed before add so activation is recorded',()=>sandbox(dir=>{
 const f=fixture(dir);ok(install(f,[],'good'))
 const pkg=JSON.parse(readFileSync(join(f.profile,'package.json')));pkg.dsh.profile.bundles=pkg.dsh.profile.bundles.filter(v=>v!=='verme-updater');writeFileSync(join(f.profile,'package.json'),JSON.stringify(pkg))
 const r=install(f,[],'good');ok(r)
 assert.deepEqual(removes(f),['verme-updater'],'inactive dependency was not removed first: '+JSON.stringify(calls(f)))
 assert.equal(adds(f,'verme-updater').length,2)
 assert.ok(JSON.parse(readFileSync(join(f.profile,'package.json'))).dsh.profile.bundles.includes('verme-updater'))
}))
psTest('uninstall removes both plugins, updater first, and confirms full absence',()=>sandbox(dir=>{
 const f=fixture(dir);ok(install(f,[],'good'));const r=install(f,['-Uninstall'],'remove-good');ok(r)
 assert.equal(existsSync(join(f.profile,'node_modules/verme-gate')),false);assert.equal(existsSync(join(f.profile,'node_modules/verme-updater')),false)
 const pkg=JSON.parse(readFileSync(join(f.profile,'package.json')))
 assert.deepEqual(pkg.dsh.profile.bundles,['other'])
 for(const section of ['dependencies','devDependencies','optionalDependencies']) assert.deepEqual(pkg[section]||{},{} ,'declared dependency survived uninstall: '+section)
 assert.equal(existsSync(join(f.root,'verme-gate.state')),false);assert.equal(existsSync(join(f.root,'bin/verme-gate.cmd')),false);assert.equal(existsSync(join(f.root,'bin/dsh.cmd')),false)
 assert.deepEqual(removes(f),['verme-updater','verme-gate'])
}))
for(const [mode,pattern,name] of [
 ['updater-add-fail',/plugin add апдейтера завершился ошибкой/,'updater add failure rolls back the whole kit'],
 ['updater-inactive',/апдейтер не активирован в dsh\.profile\.bundles/,'unconfirmed updater activation rolls back the whole kit'],
 ['updater-no-entrypoint',/апдейтер установлен без entrypoint/,'updater without entrypoint rolls back the whole kit'],
 ['updater-wrong-version',/ожидалась версия апдейтера 0\.3\.3, установлена 0\.3\.2/,'updater version different from manifest rolls back the whole kit'],
 ['updater-health',/апдейтер не отвечает на \/verme-updater\/api\/health/,'missing updater health route rolls back the whole kit'],
]) psTest(name,()=>sandbox(dir=>{
 const f=fixture(dir);const r=install(f,[],mode);assert.notEqual(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,pattern,r.stdout+r.stderr);previous(f)
}))
for(const lock of ['root','profile']) psTest('fail-fast '+lock+' lock uses a real competing process',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-powershell-lock-'));let holder
 try {
  const f=fixture(dir),ready=join(dir,'ready'),path=lock==='root'?join(f.root,'.installer.lock'):join(f.home,'profiles/.verme-gate-web.lock')
  const script=join(dir,'hold.ps1');writeFileSync(script,'$h=[IO.File]::Open('+q(path)+',[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);[IO.File]::WriteAllText('+q(ready)+',"ready");try{[Console]::In.ReadLine()|Out-Null}finally{$h.Dispose()}')
  holder=spawn(pwsh,['-NoProfile','-File',script],{stdio:['pipe','ignore','ignore']});await until(()=>existsSync(ready));const r=install(f);assert.notEqual(r.status,0);assert.match(r.stdout,/lock busy/);assert.equal(existsSync(join(f.root,'calls')),false);previous(f)
 }finally{if(holder){holder.stdin.end('\n');await new Promise(r=>holder.on('close',r))}rmSync(dir,{recursive:true,force:true})}
})
psTest('journal recovers a real interrupted profile snapshot before reading partial version',()=>sandbox(dir=>{
 const f=fixture(dir);ok(helpers(dir,txSetup(f)+'Begin-Transaction; Set-Content -LiteralPath (Join-Path $ProfileDir "node_modules/verme-gate/package.json") \'{"version":"0.4.4"}\'; Remove-Item -LiteralPath (Join-Path $ProfileDir "node_modules/verme-gate/index.js"); exit 0'))
 assert.ok(existsSync(join(f.root,'transaction.json')));const r=install(f);assert.notEqual(r.status,0);assert.match(r.stdout,/recovering interrupted/);previous(f);assert.equal(existsSync(join(f.root,'transaction.json')),false)
}))
psTest('journal backup is private and preserves profile links without copying HOME',()=>sandbox(dir=>{
 const f=fixture(dir);const outside=join(f.home,'sessions');mkdirSync(outside);writeFileSync(join(outside,'keep'),'session');symlinkSync(outside,join(f.profile,'session-link'))
 ok(helpers(dir,txSetup(f)+'Begin-Transaction; [IO.File]::WriteAllText('+q(join(dir,'backup-path'))+', $script:Transaction.Backup)'))
 const backup=readFileSync(join(dir,'backup-path'),'utf8');assert.equal(existsSync(join(backup,'sessions')),false)
 assert.equal(statSync(backup).mode & 0o777,0o700);assert.ok(lstatSync(join(backup,'profile/session-link')).isSymbolicLink());assert.equal(readlinkSync(join(backup,'profile/session-link')),outside)
}))
psTest('command deadline stops and waits for its real child tree',()=>sandbox(dir=>{
 const bin=join(dir,'hang.js'), pids=join(dir,'pids');writeFileSync(bin,'const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});require("fs").writeFileSync(process.env.VG_PIDS,JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000)')
 const log=join(dir,'timeout.log');const r=helpers(dir,'$p=Start-OwnedProcess '+q(process.execPath)+' @('+q(bin)+') '+q(log)+'; Wait-OwnedProcess $p "fixture" '+q(log)+' 1',{VG_PIDS:pids});assert.notEqual(r.status,0);assert.match(r.stderr,/command timeout/)
 for(const pid of JSON.parse(readFileSync(pids))) assert.equal(isLive(pid),false,'owned child remains alive: '+pid)
}))
psTest('cancelled installer retains recovery journal and no unowned process is killed',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-powershell-cancel-'));let child,worker;const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})
 try {
  const f=fixture(dir);worker=spawnResult(pwsh,['-NoProfile','-File',f.installer,'-Root',f.root,'-DshHome',f.home,'-Offline'],{VG_MODE:'hang',VG_CALLS:join(f.root,'calls'),HOME:f.home,USERPROFILE:f.home})
  await until(()=>existsSync(join(f.root,'calls.pid')));child=Number(readFileSync(join(f.root,'calls.pid')));worker.p.kill('SIGTERM');await worker.result;assert.equal(isLive(sentinel.pid),true,'cancel killed an unrelated process')
  const r=install(f);assert.notEqual(r.status,0);previous(f);assert.equal(isLive(child),false)
 }finally{if(worker&&worker.p.exitCode===null)worker.p.kill('SIGKILL');if(child&&isLive(child))process.kill(child,'SIGKILL');sentinel.kill('SIGKILL');rmSync(dir,{recursive:true,force:true})}
})
psTest('real npm offline cache miss makes zero HTTP requests',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-powershell-offline-'));const requests=[];const server=createServer((req,res)=>{requests.push(req.url);res.writeHead(404);res.end('{}')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
 try {
  const npm=join(dirname(process.execPath),'../lib/node_modules/npm');assert.ok(existsSync(join(npm,'bin/npm-cli.js')),'actual npm CLI required')
  const n=join(dir,'node');mkdirSync(join(n,'node_modules'),{recursive:true});symlinkSync(process.execPath,join(n,'node.exe'));symlinkSync(npm,join(n,'node_modules/npm'))
  const script=join(dir,'offline.ps1'),log=join(dir,'npm.log');const extract='$t=$null;$e=$null;$a=[System.Management.Automation.Language.Parser]::ParseFile('+q(source)+',[ref]$t,[ref]$e);$a.EndBlock.Statements|Where-Object{$_ -is [System.Management.Automation.Language.FunctionDefinitionAst]}|ForEach-Object{Invoke-Expression $_.Extent.Text};'
  writeFileSync(script,'$ErrorActionPreference="Stop";'+extract+'$Offline=$true;$env:npm_config_cache='+q(join(dir,'cache'))+';$r=Invoke-NpmOnce '+q(n)+' '+q(join(dir,'prefix'))+' "not-in-cache-fixture@1.0.0" '+q(log)+';if($r.Ok){throw "unexpected success"}')
  const r=await spawnResult(pwsh,['-NoProfile','-File',script],{HOME:dir,USERPROFILE:dir,npm_config_registry:'http://127.0.0.1:'+server.address().port,npm_config_userconfig:join(dir,'empty-npmrc'),npm_config_globalconfig:join(dir,'empty-global-npmrc')}).result;ok(r);assert.deepEqual(requests,[],r.stdout+r.stderr)
  // Каждая попытка npm теперь пишет свою пару логов: читаем ту, о которой сообщил установщик.
  const errs=readdirSync(dir).filter(name=>/\.log\.err$/.test(name));assert.equal(errs.length,1,errs.join(','))
  const errText=readFileSync(join(dir,errs[0]),'utf8');assert.match(errText,/ENOTCACHED|cache/i)
 }finally{await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true})}
})

psTest('invalid network manifest is not a fallback and never replaces valid local pin',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-powershell-invalid-http-'));const server=createServer((req,res)=>res.end(manifest('0.4.4',{'plugin.version':'../outside'})));await new Promise(r=>server.listen(0,'127.0.0.1',r))
 try{const f=fixture(dir),local=join(f.root,'manifest.txt');writeFileSync(local,manifest('0.4.3'));const r=await spawnResult(pwsh,['-NoProfile','-File',f.installer,'-Root',f.root,'-DshHome',f.home,'-Base','http://127.0.0.1:'+server.address().port],{HOME:f.home,USERPROFILE:f.home}).result;assert.notEqual(r.status,0);assert.match(r.stdout,/invalid plugin version/);assert.equal(readFileSync(local,'utf8'),manifest('0.4.3'));assert.equal(existsSync(join(f.root,'calls')),false);previous(f)}finally{await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true})}
})
psTest('tampered recovery snapshot fails closed before deleting the current profile',()=>sandbox(dir=>{
 const f=fixture(dir);ok(helpers(dir,txSetup(f)+'Begin-Transaction;[IO.File]::WriteAllText('+q(join(dir,'backup-path'))+',$script:Transaction.Backup)'));const backup=readFileSync(join(dir,'backup-path'),'utf8');writeFileSync(join(backup,'profile/node_modules/verme-gate/index.js'),'corrupt backup')
 const r=install(f);assert.notEqual(r.status,0);previous(f);assert.ok(existsSync(join(f.root,'transaction.json')))
}))
psTest('incomplete journal schema never authorizes removing a profile',()=>sandbox(dir=>{
 const f=fixture(dir);ok(helpers(dir,txSetup(f)+'Begin-Transaction'));const journal=join(f.root,'transaction.json');const j=JSON.parse(readFileSync(journal));delete j.HadProfile;writeFileSync(journal,JSON.stringify(j));const r=install(f);assert.notEqual(r.status,0);previous(f);assert.ok(existsSync(journal))
}))
psTest('missing manifest cannot prevent recovery or confirmed uninstall',()=>sandbox(dir=>{
 const f=fixture(dir);ok(helpers(dir,txSetup(f)+'Begin-Transaction;Set-Content -LiteralPath (Join-Path $ProfileDir "node_modules/verme-gate/package.json") \'{"version":"0.4.4"}\''));rmSync(join(f.kit,'manifest.txt'));const r=install(f,['-Uninstall']);assert.notEqual(r.status,0);assert.match(r.stdout,/recovering interrupted/);previous(f)
}))
psTest('runtime repair stages beside an in-use version instead of deleting it',()=>sandbox(dir=>{
 const tools=join(dir,'tools'),old=join(tools,'node/1.0.0'),stage=join(dir,'stage');mkdirSync(old,{recursive:true});writeFileSync(join(old,'keep'),'old');symlinkSync(old,join(tools,'node/current'));mkdirSync(stage);writeFileSync(join(stage,'keep'),'new')
 ok(helpers(dir,'$Tools='+q(tools)+';Install-RuntimeDirectory node 1.0.0 '+q(stage)));assert.equal(readFileSync(join(old,'keep'),'utf8'),'old');assert.equal(readFileSync(join(tools,'node/current/keep'),'utf8'),'new')
}))
psTest('failed plugin update restores previous runtime current target too',()=>sandbox(dir=>{
 const f=fixture(dir),old=join(f.root,'tools/pnpm/10.30.0');mkdirSync(old);writeFileSync(join(old,'keep'),'old runtime');symlinkSync(old,join(f.root,'tools/pnpm/current'));const r=install(f);assert.notEqual(r.status,0);assert.match(r.stdout,/plugin add failed/);previous(f);assert.equal(readlinkSync(join(f.root,'tools/pnpm/current')),old);assert.equal(readFileSync(join(f.root,'tools/pnpm/current/keep'),'utf8'),'old runtime')
}))
psTest('runtime current with a different version selects a verified cached pin',()=>sandbox(dir=>{
 const f=fixture(dir),desired=join(f.root,'tools/dsh/0.2.1-rc.2/node_modules/@deepseek-ai/dsh/lib');mkdirSync(desired,{recursive:true});writeFileSync(join(desired,'bin.js'),readFileSync(join(f.root,'tools/dsh/current/node_modules/@deepseek-ai/dsh/lib/bin.js')));writeFileSync(join(f.root,'tools/dsh/current/node_modules/@deepseek-ai/dsh/lib/bin.js'),'console.log("0.1.0")');const r=install(f);assert.notEqual(r.status,0);assert.match(r.stdout,/plugin add failed/,r.stdout+r.stderr);previous(f)
}))
psTest('purge preserves unrelated root data and user sessions',()=>sandbox(dir=>{
 const f=fixture(dir);writeFileSync(join(f.root,'unrelated'),'keep');mkdirSync(join(f.home,'sessions'));writeFileSync(join(f.home,'sessions/keep'),'session');const r=install(f,['-Uninstall','-Purge','-Yes'],'remove-good');ok(r);assert.equal(readFileSync(join(f.root,'unrelated'),'utf8'),'keep');assert.equal(readFileSync(join(f.home,'sessions/keep'),'utf8'),'session');assert.equal(existsSync(join(f.root,'tools')),false)
}))
test('PowerShell hardening: committed cleanup failure retains recoverable journal', {skip:!available || process.getuid?.()===0},()=>sandbox(dir=>{
 const f=fixture(dir);ok(helpers(dir,txSetup(f)+'Begin-Transaction;[IO.File]::WriteAllText('+q(join(dir,'backup-path'))+',$script:Transaction.Backup)'));const backup=readFileSync(join(dir,'backup-path'),'utf8');chmodSync(backup,0)
 let r
 try {r=helpers(dir,txSetup(f)+'$script:Transaction=Get-Content -LiteralPath $JournalPath -Raw|ConvertFrom-Json;Complete-Transaction')}finally{if(existsSync(backup))chmodSync(backup,0o700)}
 ok(r);const journal=join(f.root,'transaction.json');assert.equal(JSON.parse(readFileSync(journal)).Phase,'committed');previous(f);ok(helpers(dir,txSetup(f)+'Recover-Transaction'));assert.equal(existsSync(journal),false)
}))
psTest('another root cannot adopt an interrupted shared profile',()=>sandbox(dir=>{
 const f=fixture(dir);ok(helpers(dir,txSetup(f)+'Begin-Transaction;Set-Content -LiteralPath (Join-Path $ProfileDir "node_modules/verme-gate/package.json") \'{"version":"0.4.4"}\''));const other=join(dir,'other-root')
 const r=spawnSync(pwsh,['-NoProfile','-File',f.installer,'-Root',other,'-DshHome',f.home,'-Offline'],{encoding:'utf8',timeout:30000,env:{...process.env,HOME:f.home,USERPROFILE:f.home,VG_MODE:'good',VG_CALLS:join(f.root,'calls')}})
 assert.notEqual(r.status,0);assert.match(r.stdout,/uncertain transaction owned by another root/,r.stdout+r.stderr);assert.equal(existsSync(join(f.root,'calls')),false);assert.ok(existsSync(join(f.root,'transaction.json')))
 const recovered=install(f);assert.notEqual(recovered.status,0);previous(f)
}))
psTest('SIGKILL leaves no mutating child and retry recovers the durable snapshot',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-powershell-hard-cancel-'));let worker,child
 try {
  const f=fixture(dir);worker=spawnResult(pwsh,['-NoProfile','-File',f.installer,'-Root',f.root,'-DshHome',f.home,'-Offline'],{VG_MODE:'hang',VG_CALLS:join(f.root,'calls'),HOME:f.home,USERPROFILE:f.home})
  await until(()=>existsSync(join(f.root,'calls.pid')));child=Number(readFileSync(join(f.root,'calls.pid')));worker.p.kill('SIGKILL');await worker.result;await until(()=>!isLive(child));assert.ok(existsSync(join(f.root,'transaction.json')));const r=install(f);assert.notEqual(r.status,0);assert.match(r.stdout,/recovering interrupted/);previous(f)
 }finally{if(worker&&worker.p.exitCode===null)worker.p.kill('SIGKILL');if(child&&isLive(child))process.kill(child,'SIGKILL');rmSync(dir,{recursive:true,force:true})}
})

for(const section of ['dependencies','devDependencies','optionalDependencies']) psTest('uninstall rejects remaining '+section+' after no-effect remove',()=>sandbox(dir=>{
 const f=fixture(dir);rmSync(join(f.profile,'node_modules/verme-gate'),{recursive:true})
 const pkg={dsh:{profile:{bundles:['other']}},[section]:{'verme-gate':'old'}};writeFileSync(join(f.profile,'package.json'),JSON.stringify(pkg))
 const result=install(f,['-Uninstall'],'remove-noeffect');assert.notEqual(result.status,0,result.stdout+result.stderr)
 assert.equal(readFileSync(join(f.root,'verme-gate.state'),'utf8'),'confirmed previous state')
 assert.equal(readFileSync(join(f.root,'bin/verme-gate.cmd'),'utf8'),'old launcher')
 assert.equal(JSON.parse(readFileSync(join(f.profile,'package.json')))[section]['verme-gate'],'old')
}))

psTest('root inside the target profile is rejected before snapshot even in dry-run',()=>sandbox(dir=>{
 const f=fixture(dir),root=join(f.profile,'nested-installer'),before=readFileSync(join(f.profile,'package.json'),'utf8')
 const r=spawnSync(pwsh,['-NoProfile','-File',join(f.kit,'install.ps1'),'-Root',root,'-DshHome',f.home,'-Offline','-DryRun'],{encoding:'utf8',timeout:15000,env:{PATH:process.env.PATH,HOME:dir,USERPROFILE:dir,LOCALAPPDATA:dir}})
 assert.notEqual(r.status,0,r.stdout+r.stderr);assert.equal(readFileSync(join(f.profile,'package.json'),'utf8'),before)
}))

for(const mode of ['checksum','partial','incompatible','good']) psTest('local manifest is committed only with verified update: '+mode,async()=>{
 const dir=mkdtempSync(join(tmpdir(),'vg-manifest-transaction-'));let server
 try {
  const f=fixture(dir),old=manifest('0.4.3'),next=mode==='checksum'?manifest().replace(/^plugin.sha256=.*$/m,'plugin.sha256='+'0'.repeat(64)):manifest()
  writeFileSync(join(f.root,'manifest.txt'),old)
  server=createServer((req,res)=>res.end(next));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const child=spawn(pwsh,['-NoProfile','-File',f.installer,'-Root',f.root,'-DshHome',f.home,'-Base','http://127.0.0.1:'+server.address().port],{env:{...process.env,USERPROFILE:f.home,HOME:f.home,VG_CALLS:join(f.root,'calls'),VG_MODE:mode},stdio:['ignore','pipe','pipe']})
  let output='';child.stdout.on('data',c=>output+=c);child.stderr.on('data',c=>output+=c)
  const timer=setTimeout(()=>child.kill('SIGKILL'),30000),code=await new Promise(resolve=>child.once('close',resolve));clearTimeout(timer)
  if(mode==='good')assert.equal(code,0,output);else {assert.notEqual(code,0,output);previous(f)}
  assert.equal(readFileSync(join(f.root,'manifest.txt'),'utf8'),mode==='good'?next:old,'failed update replaced verified local manifest')
 } finally {if(server){server.closeAllConnections();server.close()}rmSync(dir,{recursive:true,force:true})}
})
