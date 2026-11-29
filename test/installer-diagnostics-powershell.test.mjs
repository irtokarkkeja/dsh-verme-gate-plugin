import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../portable/install.ps1', import.meta.url))
const pwsh = process.env.PWSH || 'pwsh'
const available = spawnSync(pwsh, ['-NoProfile', '-Command', 'exit 0']).status === 0
const q = s => "'" + s.replaceAll("'", "''") + "'"

function fixture(t, child, withNode = true) {
  const root = mkdtempSync(join(tmpdir(), 'vg npm diagnostics-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const nodeDir = join(root, 'tools/node/current')
  const cliDir = join(nodeDir, 'node_modules/npm/bin')
  const logs = join(root, 'logs')
  mkdirSync(cliDir, { recursive: true })
  mkdirSync(logs)
  if (withNode) copyFileSync(process.execPath, join(nodeDir, 'node.exe'))
  writeFileSync(join(cliDir, 'npm-cli.js'), child)
  const stem = join(logs, 'npm-pnpm.log')
  const marker = join(root, 'npm-started')
  const journal = join(root, 'transaction.json')
  const script = join(root, 'probe.ps1')
  function run(body, env = {}) {
    writeFileSync(script, [
      '$ErrorActionPreference = "Stop"',
      '$tokens = $null; $errors = $null',
      '$ast = [System.Management.Automation.Language.Parser]::ParseFile(' + q(source) + ', [ref]$tokens, [ref]$errors)',
      'if ($errors.Count) { throw ($errors | Out-String) }',
      '$ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] } | ForEach-Object { Invoke-Expression $_.Extent.Text }',
      '$Root = ' + q(root) + '; $Logs = ' + q(logs) + '; $Tools = ' + q(join(root, 'tools')),
      '$nodeDir = ' + q(nodeDir) + '; $stem = ' + q(stem) + '; $JournalPath = ' + q(journal),
      '$script:Transaction = $null; $script:OwnedProcesses = @(); $Offline = $false',
      body,
    ].join('\n'))
    const r = spawnSync(pwsh, ['-NoProfile', '-File', script], {
      encoding: 'utf8', timeout: 20000,
      env: { ...process.env, VG_STARTED: marker, VG_GENERATION: '1', ...env },
    })
    assert.ifError(r.error)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    return r.stdout + r.stderr
  }
  return { root, logs, marker, journal, run }
}

const streamPaths = (output, logs) => readdirSync(logs).filter(name => name.endsWith('.log')).map(name => {
  const stdout = join(logs, name)
  const stderr = stdout + '.err'
  assert.ok(output.includes(stdout), output)
  assert.ok(output.includes(stderr), output)
  return [stdout, stderr]
})

function psTest(name, fn) { test('PowerShell npm diagnostics: ' + name, { skip: !available }, fn) }

psTest('retains both retry streams across separate installer processes and reports exit 37', t => {
  const f = fixture(t, String.raw`
const fs = require("fs");
const marker = process.env.VG_STARTED + process.env.VG_GENERATION;
const mode = fs.existsSync(marker) ? "retry" : "direct";
fs.writeFileSync(marker, "started");
process.stdout.write("stdout-fixture-" + process.env.VG_GENERATION + "-" + mode + "\n")
process.stderr.write("stderr-fixture-" + process.env.VG_GENERATION + "-" + mode + "\n")
process.exitCode = 37
`)
  const install = 'if (Invoke-Npm $Root "pnpm@10.33.2" $stem) { throw "unexpected npm success" }'
  const first = f.run(install, { HTTPS_PROXY: 'http://synthetic-credential@127.0.0.1:99' })
  assert.equal((first.match(/exit code[: ]+37/gi) || []).length, 2, first)
  assert.doesNotMatch(first, /synthetic-credential|stdout-fixture|stderr-fixture/)
  const pairs = streamPaths(first, f.logs)
  assert.equal(pairs.length, 2)
  const firstContents = pairs.map(pair => pair.map(path => readFileSync(path, 'utf8').trim())).sort()
  assert.deepEqual(firstContents, ['direct', 'retry'].map(mode => ['stdout-fixture-1-' + mode, 'stderr-fixture-1-' + mode]))
  const second = f.run(install, { VG_GENERATION: '2', HTTPS_PROXY: 'http://127.0.0.1:99' })
  assert.equal((second.match(/exit code[: ]+37/gi) || []).length, 2, second)
  assert.equal(readdirSync(f.logs).length, 8)
  assert.deepEqual(pairs.map(pair => pair.map(path => readFileSync(path, 'utf8').trim())).sort(), firstContents)
})

psTest('reports a numeric timeout and terminates the running supervisor', t => {
  const f = fixture(t, 'console.log("before timeout"); setTimeout(() => {}, 3000)')
  const output = f.run([
    '$p = Start-OwnedProcess (Join-Path $nodeDir "node.exe") @((Join-Path $nodeDir "node_modules/npm/bin/npm-cli.js")) $stem',
    'try { $null = Wait-OwnedProcess $p "npm pnpm@10.33.2" $stem 1; throw "unexpected npm success" }',
    'catch { Write-Host $_.Exception.Message }',
    'if ($script:OwnedProcesses.Count -ne 1 -or -not $script:OwnedProcesses[0].HasExited) { throw "supervisor still running or was never started" }',
  ].join('\n'))
  assert.match(output, /timeout: npm .* after 1 seconds/i)
  const [[stdout]] = streamPaths(output, f.logs)
  assert.match(readFileSync(stdout, 'utf8'), /before timeout/)
})

psTest('reports a numeric launch error for missing node.exe', t => {
  const f = fixture(t, '', false)
  const output = f.run('try { $null = Invoke-NpmOnce $nodeDir $Root "pnpm@10.33.2" $stem; throw "unexpected npm success" } catch { Write-Host $_.Exception.Message }')
  assert.match(output, /npm .*launch failed.*(?:HResult 0x[0-9A-F]{8}|Windows code \d+)/i)
  assert.equal(streamPaths(output, f.logs).length, 1)
  assert.equal(readdirSync(f.logs).length, 2)
})

psTest('prints journal replacement failure before gate, blocks npm and preserves rollback', t => {
  const f = fixture(t, 'require("fs").writeFileSync(process.env.VG_STARTED, "bad")')
  const output = f.run([
    '$ProfileDir = Join-Path $Root "profile"; $BinDir = Join-Path $Root "bin"; $StateF = Join-Path $Root "state"; $ProfileMarker = Join-Path $Root "marker"',
    '[IO.Directory]::CreateDirectory($ProfileDir) | Out-Null; $profileFile = Join-Path $ProfileDir "old"; [IO.File]::WriteAllText($profileFile, "before")',
    'Begin-Transaction; $original = [IO.File]::ReadAllText($JournalPath)',
    'if (Test-Windows) { $locked = [IO.File]::Open($JournalPath, "Open", "Read", "Read") }',
    'else { [IO.File]::Delete($JournalPath); [IO.Directory]::CreateDirectory($JournalPath) | Out-Null }',
    'try { $null = Invoke-NpmOnce $nodeDir $Root "pnpm@10.33.2" $stem; throw "unexpected npm success" }',
    'catch { Write-Host $_.Exception.Message }',
    'finally { if ($locked) { $locked.Dispose() } else { [IO.Directory]::Delete($JournalPath); [IO.File]::WriteAllText($JournalPath, $original) } }',
    'if ([IO.File]::ReadAllText($JournalPath) -cne $original) { throw "journal changed after failed replace" }',
    '[IO.File]::WriteAllText($profileFile, "fixture mutation"); Restore-Transaction',
    'if ([IO.File]::ReadAllText($profileFile) -cne "before" -or (Test-Path -LiteralPath $JournalPath)) { throw "rollback did not finish" }',
  ].join('\n'))
  assert.ok(output.includes(f.journal), output)
  assert.match(output, /journal.*(?:HResult 0x[0-9A-F]{8}|Windows code \d+).*npm (?:was )?not started/i)
  assert.equal(existsSync(f.marker), false)
  assert.equal(streamPaths(output, f.logs).length, 1)
  assert.equal(readdirSync(f.logs).length, 2, 'process control files should not survive')
})
