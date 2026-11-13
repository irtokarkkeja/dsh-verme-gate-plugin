import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
const pwsh = process.env.PWSH || 'pwsh'
const available = spawnSync(pwsh, ['-NoProfile','-Command','exit 0']).status === 0
const path = fileURLToPath(new URL('../portable/install.ps1', import.meta.url))
const version = '0.4.4'
const activationCases = [
  ['actual API shape', { phase:'ready', plugin:{version}, dsh:{ok:true} }, true],
  ['wrong version', { phase:'ready', plugin:{version:'0.4.3'}, dsh:{ok:true} }, false],
  ['incompatible DSH', { phase:'ready', plugin:{version}, dsh:{ok:false} }, false],
  ['unknown compatibility', { phase:'ready', plugin:{version} }, false],
  ['compatibility string is not boolean', { phase:'ready', plugin:{version}, dsh:{ok:'True'} }, false],
  ['failed phase', { phase:'failed', plugin:{version}, dsh:{ok:true} }, false],
  ['legacy mock-only root version', { phase:'ready', version, dsh:{ok:true} }, false],
]
for (const [name, state, success] of activationCases) test('PowerShell activation contract: ' + name, { skip:!available }, () => {
  const dir=mkdtempSync(join(tmpdir(),'verme-activation-contract-'))
  try {
    writeFileSync(join(dir,'state.json'),JSON.stringify(state))
    const code='$ErrorActionPreference="Stop"\n$tokens=$null; $errors=$null; $ast=[System.Management.Automation.Language.Parser]::ParseFile(\''+path.replaceAll("'","''")+'\',[ref]$tokens,[ref]$errors)\n$fn=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq "Assert-ActivationState"},$true)\nif(-not $fn) { throw "missing production activation checker" }\nInvoke-Expression $fn.Extent.Text\n$state=Get-Content -LiteralPath \''+join(dir,'state.json')+'\' -Raw | ConvertFrom-Json\nAssert-ActivationState $state "'+version+'"\n'
    writeFileSync(join(dir,'run.ps1'),code)
    const result=spawnSync(pwsh,['-NoProfile','-File',join(dir,'run.ps1')],{encoding:'utf8',timeout:15000})
    if(success)assert.equal(result.status,0,result.stdout+result.stderr);else assert.notEqual(result.status,0,result.stdout+result.stderr)
  } finally {rmSync(dir,{recursive:true,force:true})}
})

test('PowerShell verifier obeys pinned CLI canonical selected-profile argv', {skip:!available}, () => {
  const dir=mkdtempSync(join(tmpdir(),'verme-verifier-argv-'))
  try {
    const fixture=fileURLToPath(new URL('./fixtures/verify-cli-contract.ps1',import.meta.url))
    const r=spawnSync(pwsh,['-NoProfile','-File',fixture,'-Source',path,'-Work',dir],{encoding:'utf8',timeout:15000})
    assert.equal(r.status,0,r.stdout+r.stderr)
  } finally {rmSync(dir,{recursive:true,force:true})}
})

test('Bash generated launcher obeys pinned CLI canonical selected-profile argv', () => {
  const source=readFileSync(new URL('../portable/install.sh',import.meta.url),'utf8')
  const start=source.indexOf('write_launcher() {'), end=source.indexOf('\n}\n',start)
  assert.ok(start>=0 && end>start,'missing production launcher helper')
  const dir=mkdtempSync(join(tmpdir(),'verme-launcher-cli-'))
  try {
    const tools=join(dir,'tools'),bin=join(dir,'bin'),work=join(dir,'work'),cli=join(dir,'cli.mjs')
    for(const path of [join(tools,'node/current/bin'),bin,work])mkdirSync(path,{recursive:true})
    symlinkSync(process.execPath,join(tools,'node/current/bin/node'))
    writeFileSync(cli,'const a=process.argv.slice(2); if(a.includes("web")&&a.includes("--profile")){console.error("pinned DSH rejects web --profile: select a profile only once");process.exit(2)} console.log(JSON.stringify(a))\n')
    const script='set -eu\nDSH_BIN_PATH() { printf "%s" "$CLI_FIXTURE"; }\n'+source.slice(start,end+3)+'\nwrite_launcher verme-gate\n'
    const make=spawnSync('bash',['-c',script],{encoding:'utf8',timeout:15000,env:{PATH:process.env.PATH,ROOT:dir,TOOLS:tools,BIN:bin,WORK:work,HOME_DIR:join(dir,'home'),CACHE:join(dir,'cache'),DSH_STORE:'',PROFILE_NAME:'qa-web',CLI_FIXTURE:cli}})
    assert.equal(make.status,0,make.stderr)
    const run=spawnSync(join(bin,'verme-gate'),['--no-open'],{encoding:'utf8',timeout:15000})
    assert.equal(run.status,0,run.stdout+run.stderr)
    assert.deepEqual(JSON.parse(run.stdout),['--profile','qa-web','--no-open'])
  } finally {rmSync(dir,{recursive:true,force:true})}
})

for(const [name,state,success] of activationCases) test('Bash activation contract: '+name, () => {
  const source=readFileSync(new URL('../portable/install.sh',import.meta.url),'utf8')
  const start=source.indexOf('activation_verdict() {'),end=source.indexOf('\n}\n',start)
  assert.ok(start>=0 && end>start,'missing production activation checker')
  const dir=mkdtempSync(join(tmpdir(),'verme-bash-activation-'))
  try {
    const tools=join(dir,'tools');mkdirSync(join(tools,'node/current/bin'),{recursive:true})
    symlinkSync(process.execPath,join(tools,'node/current/bin/node'))
    const stateFile=join(dir,'state.json');writeFileSync(stateFile,JSON.stringify(state))
    const script='set -eu\nrun_with_progress() { local log="$2"; shift 2; "$@" >"$log" 2>&1; }\n'+source.slice(start,end+3)+'\nactivation_verdict\n'
    const result=spawnSync('bash',['-c',script],{encoding:'utf8',timeout:15000,env:{PATH:process.env.PATH,TOOLS:tools,WORK:dir,STATE_FILE:stateFile,INSTALLED_VER:version}})
    const diagnostic=readFileSync(join(dir,'verdict.log'),'utf8')
    if(success)assert.equal(result.status,0,diagnostic+result.stderr);else assert.notEqual(result.status,0,diagnostic+result.stderr)
  } finally {rmSync(dir,{recursive:true,force:true})}
})
