import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

test('Bash one-second deadline permits a fast command across a wall-second rollover',()=>{
 const source=readFileSync(new URL('../portable/install.sh',import.meta.url),'utf8')
 const start=source.indexOf('run_with_progress() {'),end=source.indexOf('\n}\n',start)
 assert.ok(start>=0&&end>start)
 const dir=mkdtempSync(join(tmpdir(),'vg-deadline-boundary-'))
 try {
  writeFileSync(join(dir,'clock.cjs'),'const delay=(850-Date.now()%1000+1000)%1000;setTimeout(()=>{},delay)\n')
  const prelude=String.raw`
set -eu
warn() { echo "$*" >&2; }
note() { :; }
dir_kb() { echo 0; }
stop_child() { kill "$1" 2>/dev/null || true; wait "$1" 2>/dev/null || true; }
start_owned() {
 local out="$1"; shift
 "$TEST_NODE" "$TEST_WORK/clock.cjs"
 "$@" >"$out" 2>&1 & OWNED_PID=$!
}
`
  const script=prelude+source.slice(start,end+3)+'\nrun_with_progress "$TEST_WORK" "$TEST_WORK/command.log" bash -c "sleep 0.35"\n'
  const r=spawnSync('bash',['-c',script],{encoding:'utf8',timeout:5000,env:{PATH:process.env.PATH,TEST_NODE:process.execPath,TEST_WORK:dir,VERME_GATE_COMMAND_TIMEOUT:'1'}})
  assert.equal(r.status,0,'fast child was killed before its one-second budget: '+r.stdout+r.stderr)
 } finally {rmSync(dir,{recursive:true,force:true})}
})
