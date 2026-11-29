import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

// Regression for the 2026-11-17 report: an installer root whose DACL granted only the current
// user made pnpm's staging rename fail with EPERM on a colleague's Windows machine. The
// installer must grant SYSTEM and Administrators too, repair legacy roots additively, and never
// widen access to Users. Windows-only: the fixture reads real DACLs.
const source = resolve(new URL('../portable/install.ps1', import.meta.url).pathname)
const fixture = resolve(new URL('./fixtures/windows-acl-harness.ps1', import.meta.url).pathname)
const shell = process.env.POWERSHELL || 'powershell'
const available = process.platform === 'win32' &&
  spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0

test('Windows installer ACL: private directories and legacy repair grant built-in principals',
  { skip: !available }, () => {
    const run = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, '-Source', source], { encoding: 'utf8' })
    const out = (run.stdout || '') + (run.stderr || '')
    assert.equal(run.status, 0, out)
    assert.match(out, /RESULT failures=0/)
    assert.doesNotMatch(out, /^FAIL /m)
  })
