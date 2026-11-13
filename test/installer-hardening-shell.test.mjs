import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, readlinkSync, statSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import http from 'node:http'

const source = process.env.HARDENING_BASELINE === '1'
  ? execFileSync('git', ['show', '03efcb8:plugins/dsh-mcp-access/portable/install.sh'], { encoding: 'utf8' })
  : readFileSync(new URL('../portable/install.sh', import.meta.url), 'utf8')
const hash = text => createHash('sha256').update(text).digest('hex')
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const prelude = 'set -eu\nnote() { echo "$*"; }; warn() { echo "$*" >&2; }; die() { echo "$*" >&2; exit 1; }\n'
function block(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start)
  assert.ok(start >= 0 && end > start, 'production helper boundaries exist')
  return source.slice(start, end)
}

// A separate DSH process writes the actual profile and serves real loopback HTTP.
// Faults occur after writes, at the CLI exit/HTTP boundary, not in installer helpers.
const dshFixture = String.raw`
const fs = require('fs'), path = require('path'), http = require('http');
const a = process.argv.slice(2), home = process.env.DSH_HOME;
const profile = a.includes('--profile') ? a[a.indexOf('--profile') + 1] : 'web';
const dir = path.join(home, 'profiles', profile), pkg = path.join(dir, 'node_modules/verme-gate');
const write = (p,v) => { fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,v); };
const readProfile = () => { try { return JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8')); } catch { return {}; } };
const bundles = () => ((readProfile().dsh||{}).profile||{}).bundles || [];
const saveBundles = list => { const m = readProfile(); m.dsh = m.dsh || {}; m.dsh.profile = m.dsh.profile || {}; m.dsh.profile.bundles = list; write(path.join(dir,'package.json'), JSON.stringify(m)); };
if (a[0] === 'web' && a.includes('--profile')) { console.error('select a profile only once'); process.exit(2); }
if (a.includes('--fixture-env')) { console.log(JSON.stringify({home,tmp:process.env.TMPDIR,args:a})); process.exit(0); }
if (a[0] === 'plugin') {
  fs.appendFileSync(process.env.FIXTURE_CALLS, a.join(' ') + '\n');
  // Комплект ставит два плагина: вид пакета берём из имени архива в команде add.
  const fromArchive = /^(verme-gate|verme-updater)-/.exec(path.basename(a[a.length - 1] || ''));
  const plugin = fromArchive ? fromArchive[1] : 'verme-gate', target = path.join(dir, 'node_modules', plugin);
  if (a.includes('remove')) {
    if (process.env.FIXTURE_MODE === 'remove-error') process.exit(7);
    if (process.env.FIXTURE_MODE === 'remove-no-effect') process.exit(0);
    fs.rmSync(target,{recursive:true,force:true});
    saveBundles(bundles().filter(name => name !== plugin));
    process.exit(0);
  }
  fs.rmSync(target,{recursive:true,force:true});
  const version = plugin === 'verme-updater' ? (process.env.FIXTURE_UPDATER_VERSION || '0.3.3') : (process.env.FIXTURE_VERSION || '0.4.4');
  write(path.join(target,'package.json'), JSON.stringify({version}));
  write(path.join(target,'index.js'), 'new entrypoint');
  if (!bundles().includes(plugin)) saveBundles([...bundles(), plugin]);
  if (process.env.FIXTURE_MODE === 'offline-manager') {
    const child = require('child_process').spawnSync(process.execPath,[process.env.FIXTURE_NPM,'install','fixture-transitive-781234@1.0.0','--prefix',dir,'--no-audit','--no-fund'],{env:process.env,encoding:'utf8'});
    process.stdout.write(child.stdout||''); process.stderr.write(child.stderr||''); process.exit(child.status||7);
  }
  if (process.env.FIXTURE_MODE === 'partial-error') { fs.rmSync(path.join(target,'index.js')); process.exit(7); }
  if (process.env.FIXTURE_MODE === 'hang-add') {
    write(process.env.FIXTURE_CHILD, String(process.pid));
    setInterval(() => fs.writeFileSync(path.join(target,'still-writing'),String(Date.now())),30);
  } else process.exit(0);
} else if (a[0] === 'web' || a[0] === '--profile') {
  write(process.env.FIXTURE_VERIFIER,String(process.pid));
  const port = Number(a[a.indexOf('--port') + 1]);
  const srv = http.createServer((req,res) => {
    if (req.url === '/verme-updater/api/health') {
      if (process.env.FIXTURE_MODE === 'updater-health-drop') { req.socket.destroy(); return; }
      res.statusCode = process.env.FIXTURE_MODE === 'updater-unhealthy' ? 503 : 200; res.setHeader('Content-Type','application/json'); res.end('{"ok":true,"plugin":"verme-updater"}'); return;
    }
    if (!req.url.startsWith('/verme-gate/')) { res.end('login'); return; }
    res.setHeader('Content-Type','application/json');
    fs.appendFileSync(process.env.FIXTURE_API_REQUESTS,'state '+profile+'\n');
    const mode = process.env.FIXTURE_MODE;
    if (mode === 'api-hang') return;
    if (mode === 'invalid-json') res.end('broken-json {"phase":"ready"}');
    else res.end(JSON.stringify({phase: ['verify-failed','partial-error'].includes(mode) ? 'failed' : 'ready', plugin:{version: mode === 'wrong-api-version' ? '9.9.9' : JSON.parse(fs.readFileSync(path.join(pkg,'package.json'),'utf8')).version}, dsh:{ok:mode !== 'incompatible'}}));
  });
  srv.listen(port,'127.0.0.1',()=>console.log('token=fixture_token'));
} else process.exit(2);
`

function fixture(t, mode = '', rootName = 'root') {
  const dir = mkdtempSync(join(tmpdir(), 'verme-shell-hardening-'))
  t.after(() => {
    for (const name of ['child','verifier']) {
      try { process.kill(Number(readFileSync(join(dir,name),'utf8')),'SIGKILL') } catch {}
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const root = join(dir, rootName), kit = join(dir, 'kit'), home = join(root, 'home/.dsh')
  const profile = join(home, 'profiles/web'), calls = join(dir, 'calls'), child = join(dir, 'child')
  mkdirSync(kit); mkdirSync(root)
  const installer = join(kit, 'install.sh'); put(installer, source)
  const archive = 'fixture archive bytes'; put(join(kit, 'verme-gate-0.4.4.tar.gz'), archive)
  // Комплект везёт второй архив: апдейтер ставится после gate и тоже сверяется по sha.
  const updaterArchive = 'verme-updater-0.3.3.tar.gz', updaterBytes = 'fixture updater archive bytes'
  put(join(kit, updaterArchive), updaterBytes)
  const nodeVersion = process.version.slice(1)
  const manifest = [ 'installer=5', 'plugin.version=0.4.4', 'plugin.file=verme-gate-0.4.4.tar.gz', 'plugin.sha256=' + hash(archive),
    'updater.version=0.3.3', 'updater.file=' + updaterArchive, 'updater.sha256=' + hash(updaterBytes),
    'node.version=' + nodeVersion, 'node.linux-x64.url=https://fixture.invalid/node.tar.gz', 'node.linux-x64.kind=tar.gz', 'node.linux-x64.sha256=' + 'a'.repeat(64),
    'pnpm.version=10.33.2', 'pnpm.package=pnpm', 'dsh.version=0.2.1-rc.2', 'dsh.package=@deepseek-ai/dsh' ].join('\n') + '\n'
  put(join(kit,'manifest.txt'), manifest)
  for (const [name, version] of [['node',nodeVersion],['pnpm','10.33.2'],['dsh','0.2.1-rc.2']]) {
    mkdirSync(join(root,'tools',name,version),{recursive:true}); symlinkSync(version,join(root,'tools',name,'current'))
  }
  mkdirSync(join(root,'tools/node',nodeVersion,'bin'),{recursive:true}); symlinkSync(process.execPath,join(root,'tools/node',nodeVersion,'bin/node'), 'file')
  const env = { ...process.env, HOME:join(dir,'user'), XDG_DATA_HOME:join(dir,'data'), DSH_HOME:home,
    FIXTURE_MODE:mode, FIXTURE_CALLS:calls, FIXTURE_CHILD:child, FIXTURE_VERIFIER:join(dir,'verifier'), FIXTURE_API_REQUESTS:join(dir,'api-requests'), VERME_GATE_COMMAND_TIMEOUT:'3', VERME_GATE_VERIFY_TIMEOUT:'3' }
  mkdirSync(env.HOME)
  put(join(root,'tools/pnpm/10.33.2/node_modules/pnpm/bin/pnpm.cjs'), "console.log('10.33.2')")
  put(join(root,'tools/pnpm/10.33.2/node_modules/pnpm/package.json'), JSON.stringify({version:'10.33.2'}))
  put(join(root,'tools/dsh/0.2.1-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js'), dshFixture)
  put(join(root,'tools/dsh/0.2.1-rc.2/node_modules/@deepseek-ai/dsh/package.json'), JSON.stringify({version:'0.2.1-rc.2'}))
  put(join(profile,'node_modules/verme-gate/package.json'), JSON.stringify({version:'0.4.3'}))
  put(join(profile,'node_modules/verme-gate/index.js'), 'old entrypoint')
  put(join(profile,'package.json'), JSON.stringify({dsh:{profile:{bundles:['verme-gate']}}}))
  put(join(profile,'keep.txt'),'prior profile settings')
  put(join(root,'verme-gate.state'),'PLUGIN=0.4.3\n')
  put(join(root,'bin/dsh'),'old launcher')
  const args = ['--root='+root, '--offline']
  const run = (extra = [], overrides = {}) => spawnSync('bash',[installer,...args,...extra],{env:{...env,...overrides},encoding:'utf8',timeout:55000})
  const start = (extra = [], overrides = {}) => spawn('bash',[installer,...args,...extra],{env:{...env,...overrides},stdio:['ignore','pipe','pipe'],detached:true})
  return {dir,root,kit,home,profile,installer,manifest,env,args,run,start,calls,child}
}

function previousIntact(f) {
  assert.equal(readFileSync(join(f.profile,'node_modules/verme-gate/index.js'),'utf8'),'old entrypoint')
  assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-gate/package.json'),'utf8')).version,'0.4.3')
  assert.deepEqual(JSON.parse(readFileSync(join(f.profile,'package.json'),'utf8')).dsh.profile.bundles,['verme-gate'])
  assert.equal(readFileSync(join(f.root,'verme-gate.state'),'utf8'),'PLUGIN=0.4.3\n')
  assert.equal(readFileSync(join(f.root,'bin/dsh'),'utf8'),'old launcher')
}
const output = r => (r.stdout || '') + (r.stderr || '')
const completed = child => new Promise(resolve => { let out=''; child.stdout.on('data',x=>out+=x); child.stderr.on('data',x=>out+=x); child.on('exit',(code,signal)=>resolve({code,signal,out})); })
async function until(predicate) { const end=Date.now()+10000; while(Date.now()<end) { if(predicate()) return; await new Promise(r=>setTimeout(r,25)); } assert.fail('fixture boundary was not reached') }

for (const [name, change] of [
  ['traversal', m=>m.replace('plugin.version=0.4.4','plugin.version=../../sibling').replace('plugin.file=verme-gate-0.4.4.tar.gz','plugin.file=keep.txt')],
  ['missing hash', m=>m.replace(/^plugin.sha256=.*\n/m,'')],
  ['duplicate required key', m=>m+'plugin.version=0.4.4\n'],
  ['unsafe runtime version', m=>m.replace('pnpm.version=10.33.2','pnpm.version=../../outside')],
]) test('whole offline dry-run rejects manifest '+name+' without deleting data', t=> {
  const f=fixture(t); const keep=join(f.dir,'sibling/keep.txt'); put(keep,'sentinel')
  put(join(f.kit,'manifest.txt'),change(f.manifest))
  const r=f.run(['--dry-run']); assert.notEqual(r.status,0,output(r))
  assert.equal(readFileSync(keep,'utf8'),'sentinel'); previousIntact(f)
})

test('dry-run checksum mismatch preserves existing release bytes',t=> {
  const f=fixture(t), archive=join(f.root,'releases/0.4.4/verme-gate-0.4.4.tar.gz'); put(archive,'keep existing bytes')
  const r=f.run(['--dry-run']); assert.equal(r.status,0,output(r)); assert.equal(readFileSync(archive,'utf8'),'keep existing bytes'); previousIntact(f)
})

test('release directory symlink cannot write outside root',t=> {
  const f=fixture(t), outside=join(f.dir,'outside'); mkdirSync(outside); mkdirSync(join(f.root,'releases')); symlinkSync(outside,join(f.root,'releases/0.4.4'))
  const r=f.run(['--dry-run']); assert.notEqual(r.status,0,output(r)); assert.equal(existsSync(join(outside,'verme-gate-0.4.4.tar.gz')),false)
})

for (const mode of ['partial-error','verify-failed','invalid-json','incompatible','wrong-api-version']) test('whole update restores working profile after '+mode,t=> {
  const f=fixture(t,mode), r=f.run(); assert.notEqual(r.status,0,output(r)); assert.match(readFileSync(f.calls,'utf8'),/ add /); previousIntact(f)
})

test('failed uninstall preserves package state and launchers', t=> {
  const f=fixture(t,'remove-error'), r=f.run(['--uninstall']); assert.notEqual(r.status,0,output(r)); previousIntact(f)
})

test('current replacement failure preserves the working link', t=> {
  const dir=mkdtempSync(join(tmpdir(),'verme-shell-current-')); t.after(()=>rmSync(dir,{recursive:true,force:true}))
  mkdirSync(join(dir,'tools/node/old'),{recursive:true}); mkdirSync(join(dir,'tools/node/new')); symlinkSync(join(dir,'tools/node/old'),join(dir,'tools/node/current'))
  const script=prelude+'TOOLS='+quote(join(dir,'tools'))+'\nROOT='+quote(dir)+'\nRUN_ID=test\nOS=Linux\n'+block(source.includes('replace_link() {') ? 'replace_link() {' : 'switch_current() {','ensure_node() {')+'\nmv() { return 7; }\nswitch_current node new\n'
  const r=spawnSync('bash',['-c',script],{encoding:'utf8'}); assert.notEqual(r.status,0); assert.equal(readlinkSync(join(dir,'tools/node/current')),join(dir,'tools/node/old'))
})

test('cancel kills owned writer before rollback and releases locks for retry',async t=> {
  const f=fixture(t,'hang-add'), child=f.start(), done=completed(child)
  t.after(()=>{ try { child.kill('SIGKILL') } catch {} })
  await until(()=>existsSync(f.child)); const pid=Number(readFileSync(f.child,'utf8'))
  t.after(()=>{ try { process.kill(pid,'SIGKILL') } catch {} })
  child.kill('SIGTERM'); const r=await done; assert.notEqual(r.code,0,r.out)
  let alive=true; try { process.kill(pid,0) } catch { alive=false }; assert.equal(alive,false,'owned writer stopped')
  previousIntact(f); const retry=f.run([], {FIXTURE_MODE:''}); assert.equal(retry.status,0,output(retry))
})

test('root and shared profile locks fail fast while another update runs',async t=> {
  const f=fixture(t,'hang-add'), child=f.start(), done=completed(child); t.after(()=>child.kill('SIGKILL'))
  await until(()=>existsSync(f.child)); const pid=Number(readFileSync(f.child,'utf8')); t.after(()=>{try{process.kill(pid,'SIGKILL')}catch{}})
  const same=f.run(['--dry-run']); assert.notEqual(same.status,0,output(same)); assert.match(output(same),/lock|блокиров/i)
  const other=join(f.dir,'second-root'); const shared=f.run(['--root='+other,'--home='+f.home,'--dry-run']); assert.notEqual(shared.status,0,output(shared)); assert.match(output(shared),/lock|блокиров/i)
  child.kill('SIGTERM'); await done; previousIntact(f)
})

test('offline npm helper cannot contact real loopback registry',async t=> {
  const dir=mkdtempSync(join(tmpdir(),'verme-shell-offline-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); let requests=0; const urls=[]
  const server=http.createServer((req,res)=>{requests++;urls.push(req.url);res.statusCode=404;res.end('{}')}); await new Promise(r=>server.listen(0,'127.0.0.1',r)); t.after(()=>server.close())
  const locatedNpm=execFileSync('bash',['-c','command -v npm'],{encoding:'utf8'}).trim()
  const npm=locatedNpm === '/snap/bin/npm' ? '/snap/node/current/lib/node_modules/npm/bin/npm-cli.js' : locatedNpm, tools=join(dir,'tools'); mkdirSync(join(tools,'node/current/bin'),{recursive:true}); symlinkSync(npm,join(tools,'node/current/bin/npm'))
  const helpers=block('dir_kb() {','# npm install с повтором')+block('npm_install() {','write_pnpm_shim() {')
  const script=prelude+'ROOT='+quote(dir)+'\nTOOLS='+quote(tools)+'\nOFFLINE=1\nLOGS='+quote(dir)+'\nRUN_ID=test\n'+helpers+'\nnpm_install '+quote(join(dir,'prefix'))+' fixture-missing-781234@1.0.0 '+quote(join(dir,'npm.log'))+'\n'
  const child=spawn('bash',['-c',script],{env:{...process.env,npm_config_registry:'http://127.0.0.1:'+server.address().port,npm_config_cache:join(dir,'cache'),npm_config_fetch_retries:'0',VERME_GATE_COMMAND_TIMEOUT:'5'}})
  const r=await completed(child); assert.notEqual(r.code,0,r.out); assert.equal(requests,0,'offline must issue zero registry requests '+JSON.stringify(urls)+': '+r.out+' '+readFileSync(join(dir,'npm.log'),'utf8'))
})

async function registry(t, reply) {
  const urls=[]
  const server=http.createServer((req,res)=>{ urls.push(req.url); reply(req,res) })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve)); t.after(()=>{server.closeAllConnections();server.close()})
  return {urls,base:'http://127.0.0.1:'+server.address().port}
}

test('invalid network manifest cannot replace valid installed manifest',async t=> {
  const f=fixture(t); f.args.pop(); put(join(f.root,'manifest.txt'),f.manifest)
  const http=await registry(t,(_req,res)=>res.end(f.manifest+'plugin.version=../../escape\n'))
  const r=await completed(f.start(['--base='+http.base,'--dry-run']))
  assert.notEqual(r.code,0,r.out); assert.match(r.out,/invalid manifest/)
  assert.equal(readFileSync(join(f.root,'manifest.txt'),'utf8'),f.manifest); previousIntact(f)
})

test('network failure uses an explicitly labelled validated local fallback',async t=> {
  const f=fixture(t); f.args.pop()
  const http=await registry(t,(_req,res)=>{res.statusCode=503;res.end('unavailable')})
  const r=await completed(f.start(['--base='+http.base,'--dry-run']))
  assert.equal(r.code,0,r.out); assert.match(r.out,/сетевой отказ/); previousIntact(f)
})

test('whole offline install sends zero HTTP or package registry requests',async t=> {
  const f=fixture(t), http=await registry(t,(_req,res)=>{res.statusCode=404;res.end('{}')})
  const r=await completed(f.start(['--base='+http.base],{npm_config_registry:http.base}))
  assert.equal(r.code,0,r.out); assert.deepEqual(http.urls,[])
  assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-gate/package.json'))).version,'0.4.4')
  // Второй bundle обязателен: без него комплект не считается установленным.
  assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-updater/package.json'))).version,'0.3.3')
  assert.deepEqual(JSON.parse(readFileSync(join(f.profile,'package.json'))).dsh.profile.bundles,['verme-gate','verme-updater'])
  assert.match(readFileSync(join(f.root,'verme-gate.state'),'utf8'),/^UPDATER=0\.3\.3$/m)
  const adds=readFileSync(f.calls,'utf8').trim().split('\n').filter(line=>line.includes(' add '))
  assert.equal(adds.length,2,'successful kit install must add both bundles')
  assert.match(adds[0],/verme-gate-0\.4\.4\.tar\.gz$/)
  assert.match(adds[1],/verme-updater-0\.3\.3\.tar\.gz$/)
  assert.match(readFileSync(join(f.root,'bin/verme-gate'),'utf8'),/export TMPDIR=.*\/root\/tmp/)
  assert.ok(existsSync(join(f.root,'tmp')))
})

test('whole offline transitive package miss refuses network and rolls back',async t=> {
  const f=fixture(t,'offline-manager'), http=await registry(t,(_req,res)=>{res.statusCode=404;res.end('{}')})
  const located=execFileSync('bash',['-c','command -v npm'],{encoding:'utf8'}).trim()
  const cli=located==='/snap/bin/npm'?'/snap/node/current/lib/node_modules/npm/bin/npm-cli.js':located
  const r=await completed(f.start(['--base='+http.base],{FIXTURE_NPM:cli,npm_config_registry:http.base,npm_config_fetch_retries:'0'}))
  assert.notEqual(r.code,0,r.out); assert.deepEqual(http.urls,[]); previousIntact(f)
  assert.match(readFileSync(join(f.root,'logs/plugin.log'),'utf8'),/ENOTCACHED|cache|offline/i)
})

test('offline check performs no network probes',async t=> {
  const f=fixture(t), http=await registry(t,(_req,res)=>{res.statusCode=404;res.end('{}')})
  const bin=join(f.dir,'check-bin'), realCurl=execFileSync('bash',['-c','command -v curl'],{encoding:'utf8'}).trim()
  const shim=join(bin,'curl')
  put(shim,'#!/usr/bin/env bash\nargs=()\nfor arg in "$@"; do if [ "$arg" = https://registry.npmjs.org/ ]; then arg="$TEST_LOCAL_REGISTRY"; fi; args+=("$arg"); done\nexec '+quote(realCurl)+' "${args[@]}"\n'.replace('\\$','$'))
  chmodSync(shim,0o700)
  const r=await completed(f.start(['--check','--base='+http.base],{PATH:bin+':'+process.env.PATH,TEST_LOCAL_REGISTRY:http.base}))
  assert.equal(r.code,0,r.out); assert.deepEqual(http.urls,[])
})

test('zero-exit uninstall must actually remove package and activation',t=> {
  const f=fixture(t,'remove-no-effect'), r=f.run(['--uninstall'])
  assert.notEqual(r.status,0,output(r)); previousIntact(f)
})

test('successful uninstall removes state only after package and activation',t=> {
  const f=fixture(t),r=f.run(['--uninstall']); assert.equal(r.status,0,output(r))
  // Снимаются оба bundle комплекта: сначала апдейтер, затем gate.
  const removals=readFileSync(f.calls,'utf8').trim().split('\n').filter(line=>line.includes(' remove ')).map(line=>line.split(' ').pop())
  assert.deepEqual(removals,['verme-updater','verme-gate'])
  assert.equal(existsSync(join(f.profile,'node_modules/verme-gate')),false)
  assert.deepEqual(JSON.parse(readFileSync(join(f.profile,'package.json'))).dsh.profile.bundles,[])
  assert.equal(existsSync(join(f.root,'verme-gate.state')),false); assert.equal(existsSync(join(f.root,'bin/dsh')),false)
})

test('updater health failure rolls the profile back',t=> {
  const f=fixture(t,'updater-unhealthy'),r=f.run()
  assert.notEqual(r.status,0,output(r)); assert.match(output(r),/verme-updater\/api\/health/); previousIntact(f)
})

test('dropped updater health connection rolls the profile back',t=> {
  // HTTP 000: соединение рвётся, пока сервер верификатора ещё жив. Установка
  // обязана откатиться, а не оставить половину комплекта.
  const f=fixture(t,'updater-health-drop'),r=f.run()
  assert.notEqual(r.status,0,output(r)); assert.match(output(r),/verme-updater\/api\/health \(HTTP 0/); previousIntact(f)
})

test('fresh install failure removes only the newly created profile',t=> {
  const f=fixture(t,'verify-failed'); rmSync(f.profile,{recursive:true}); rmSync(join(f.root,'verme-gate.state')); rmSync(join(f.root,'bin/dsh'))
  put(join(f.home,'sessions/keep.txt'),'not installer-owned')
  const r=f.run(); assert.notEqual(r.status,0,output(r)); assert.equal(existsSync(f.profile),false)
  assert.equal(readFileSync(join(f.home,'sessions/keep.txt'),'utf8'),'not installer-owned')
})

test('command deadline terminates the writer and restores the profile',t=> {
  const f=fixture(t,'hang-add'), start=Date.now(), r=f.run([],{VERME_GATE_COMMAND_TIMEOUT:'1'})
  assert.notEqual(r.status,0,output(r)); assert.match(output(r),/deadline/); assert.ok(Date.now()-start<6000)
  previousIntact(f); assert.ok(existsSync(f.child), 'writer boundary was not reached:\n'+output(r)); const pid=Number(readFileSync(f.child,'utf8')); assert.throws(()=>process.kill(pid,0))
})

test('SIGKILL retry recovers journal before choosing a baseline',async t=> {
  const f=fixture(t,'hang-add'), child=f.start(), done=completed(child)
  t.after(()=>child.kill('SIGKILL')); await until(()=>existsSync(f.child)); const pid=Number(readFileSync(f.child,'utf8'))
  t.after(()=>{try{process.kill(pid,'SIGKILL')}catch{}})
  const journal=join(f.root,'.installer-transaction')
  if (existsSync(journal)) assert.equal(statSync(journal).mode&0o777,0o700)
  child.kill('SIGKILL'); await done
  const r=f.run([],{FIXTURE_MODE:'partial-error'})
  assert.notEqual(r.status,0,output(r)); previousIntact(f)
  await until(()=>{try{process.kill(pid,0);return false}catch{return true}})
})

test('ordinary install updates then repeat and older publication do not reinstall',t=> {
  const f=fixture(t); const first=f.run(); assert.equal(first.status,0,output(first))
  const calls=readFileSync(f.calls,'utf8'),repeat=f.run(); assert.equal(repeat.status,0,output(repeat)); assert.equal(readFileSync(f.calls,'utf8'),calls)
  put(join(f.kit,'manifest.txt'),f.manifest.replaceAll('0.4.4','0.4.3')); put(join(f.kit,'verme-gate-0.4.3.tar.gz'),'fixture archive bytes')
  const older=f.run(); assert.equal(older.status,0,output(older)); assert.equal(readFileSync(f.calls,'utf8'),calls)
  assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-gate/package.json'))).version,'0.4.4')
})

test('nested npm cache symlink is rejected before any package process',t=> {
  const f=fixture(t), outside=join(f.dir,'outside'); mkdirSync(outside)
  mkdirSync(join(f.root,'cache/npm'),{recursive:true}); symlinkSync(outside,join(f.root,'cache/npm/_logs'))
  const r=f.run(); assert.notEqual(r.status,0,output(r)); assert.match(output(r),/symlink/); assert.equal(existsSync(f.calls),false); previousIntact(f)
})

test('hung activation API has a bounded deadline and rollback',t=> {
  const f=fixture(t,'api-hang'), start=Date.now(), r=f.run([],{VERME_GATE_VERIFY_TIMEOUT:'2'})
  assert.notEqual(r.status,0,output(r)); assert.ok(Date.now()-start<7500,output(r)); assert.match(readFileSync(join(f.dir,'api-requests'),'utf8'),/state/); previousIntact(f)
})

test('hung artifact download is bounded and preserves the installation',async t=> {
  const f=fixture(t); f.args.pop(); rmSync(join(f.kit,'verme-gate-0.4.4.tar.gz'))
  const http=await registry(t,(req,res)=>{if(req.url==='/manifest.txt')res.end(f.manifest)})
  const child=f.start(['--base='+http.base],{VERME_GATE_COMMAND_TIMEOUT:'2'}), done=completed(child)
  let forced=false
  // Direct and proxy attempts each have 2s plus at most 1s clock rounding; allow cleanup.
  const timer=setTimeout(()=>{forced=true;try{process.kill(-child.pid,'SIGKILL')}catch{}},8000)
  t.after(()=>clearTimeout(timer))
  const r=await done; clearTimeout(timer); assert.equal(forced,false,'download must enforce its own deadline')
  assert.notEqual(r.code,0,r.out); assert.ok(http.urls.some(url=>url.endsWith('.tar.gz'))); previousIntact(f)
})

test('another root cannot adopt an interrupted shared profile',async t=> {
  const f=fixture(t,'hang-add'), child=f.start(), done=completed(child)
  await until(()=>existsSync(f.child)); child.kill('SIGKILL'); await done
  const r=f.run(['--root='+join(f.dir,'other-root'),'--home='+f.home,'--dry-run'])
  assert.notEqual(r.status,0,output(r)); assert.match(output(r),/lock|recovery/)
  const recover=f.run([],{FIXTURE_MODE:'partial-error'}); assert.notEqual(recover.status,0,output(recover)); previousIntact(f)
})

test('version comparison cannot overflow shell arithmetic',t=> {
  const dir=mkdtempSync(join(tmpdir(),'verme-shell-version-')); t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const script=prelude+block('version_compare() {','SKIP_PLUGIN=0')+'\nversion_compare 18446744073709551616.0.0 1.0.0\n'
  const r=spawnSync('bash',['-c',script],{encoding:'utf8'}); assert.equal(r.status,0,r.stderr); assert.equal(r.stdout.trim(),'1')
})



test('generated launchers and package commands preserve spaces Unicode and shell metacharacters',t=> {
  const f=fixture(t,'','root spaces-кириллица $literal "quote"'), r=f.run()
  assert.equal(r.status,0,output(r))
  const launch=spawnSync('bash',[join(f.root,'bin/verme-gate'),'--fixture-env'],{env:f.env,encoding:'utf8'})
  assert.equal(launch.status,0,output(launch)); const env=JSON.parse(launch.stdout)
  assert.equal(env.home,f.home); assert.equal(env.tmp,join(f.root,'tmp')); assert.deepEqual(env.args,['--profile','web','--fixture-env'])
  const pnpm=spawnSync('bash',[join(f.root,'bin/pnpm'),'-v'],{encoding:'utf8'})
  assert.equal(pnpm.status,0,output(pnpm)); assert.equal(pnpm.stdout.trim(),'10.33.2')
})

test('activation verifier and launcher use the requested target profile',t=> {
  const f=fixture(t),r=f.run(['--profile=qa-web']); assert.equal(r.status,0,output(r))
  assert.match(readFileSync(join(f.dir,'api-requests'),'utf8'),/state qa-web/)
  const launch=spawnSync('bash',[join(f.root,'bin/verme-gate'),'--fixture-env'],{env:f.env,encoding:'utf8'})
  assert.equal(launch.status,0,output(launch)); assert.deepEqual(JSON.parse(launch.stdout).args,['--profile','qa-web','--fixture-env'])
  assert.equal(JSON.parse(readFileSync(join(f.profile,'node_modules/verme-gate/package.json'))).version,'0.4.3')
})


test('unconfirmed purge fails before removing the working plugin',t=> {
  const f=fixture(t),r=f.run(['--uninstall','--purge'])
  assert.notEqual(r.status,0,output(r)); previousIntact(f); assert.equal(existsSync(f.calls),false)
})


test('real slow process heartbeat includes clock stage log and preserves exit status',t=> {
  const dir=mkdtempSync(join(tmpdir(),'verme-shell-heartbeat-')); t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const log=join(dir,'npm-stage.log')
  const script=prelude+block('dir_kb() {','# npm install с повтором')+'\nrun_with_progress '+quote(dir)+' '+quote(log)+' bash -c '+quote('echo real-child; sleep 10.2; exit 7')+'\n'
  const r=spawnSync('bash',['-c',script],{encoding:'utf8',timeout:25000,env:{...process.env,VERME_GATE_COMMAND_TIMEOUT:'30'}})
  assert.equal(r.status,7,output(r)); assert.match(r.stdout,/\d\d:\d\d:\d\d.*этап: npm-stage.log/); assert.ok(r.stdout.includes(log)); assert.match(readFileSync(log,'utf8'),/real-child/)
})


for(const dryRun of [false,true]) test('shared-home '+(dryRun?'dry-run':'offline update')+' never executes unrelated PATH dsh',t=>{
 const f=fixture(t,'good'),shim=join(f.dir,'unrelated-bin/dsh'),marker=join(f.dir,'unrelated-ran')
 put(shim,'#!/usr/bin/env bash\nprintf ran > "$UNRELATED_DSH_MARKER"\nsleep 2.5\nprintf "0.2.1-rc.2\\n"\n');chmodSync(shim,0o755)
 const result=f.run(['--home='+f.home,...(dryRun?['--dry-run']:[])],{PATH:dirname(shim)+':'+process.env.PATH,UNRELATED_DSH_MARKER:marker})
 assert.equal(result.status,0,output(result));assert.equal(existsSync(marker),false,'installer executed an unrelated unowned DSH diagnostic')
})
