import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

// Regression for the macOS report (2026-11-18): the manifest validator used the regex
// /^https?:\/\/[^/]+\// . awk ends a regex literal at the first slash, and BWK awk (macOS) and
// busybox awk do that even inside a bracket class, so the class was truncated and awk refused to
// compile it. The installer then reported "invalid manifest" although the manifest was fine.
// This test runs the real validate_manifest under whatever awks the host provides, including a
// deliberately broken awk to keep the diagnostic honest.
const installer = resolve(new URL('../portable/install.sh', import.meta.url).pathname)
const fixture = resolve(new URL('./fixtures/validate-manifest.sh', import.meta.url).pathname)

const sha = c => c.repeat(64)
const manifest = [
  'plugin.version=0.0.1',
  'plugin.file=verme-gate-0.0.1.tar.gz',
  'plugin.sha256=' + sha('a'),
  'updater.version=0.0.1',
  'updater.file=verme-updater-0.0.1.tar.gz',
  'updater.sha256=' + sha('c'),
  'node.version=24.14.1',
  'pnpm.version=10.33.2',
  'pnpm.package=pnpm',
  'dsh.version=0.2.1-rc.2',
  'dsh.package=@deepseek-ai/dsh',
  'node.linux-x64.url=https://nodejs.org/dist/v24.14.1/node-v24.14.1-linux-x64.tar.xz',
  'node.linux-x64.mirror=https://cdn.npmmirror.com/binaries/node/v24.14.1/node-v24.14.1-linux-x64.tar.xz',
  'node.linux-x64.sha256=' + sha('b'),
  'node.linux-x64.kind=tar.xz'
  ].join('\n') + '\n'

function run(args) {
  return spawnSync('bash', [fixture, installer, ...args], { encoding: 'utf8' })
}

const work = mkdtempSync(join(tmpdir(), "vg-validator-"))
const good = join(work, "good.txt")
const bad = join(work, "bad-version.txt")
const traversal = join(work, "bad-url.txt")
writeFileSync(good, manifest)
writeFileSync(bad, manifest.replace('plugin.version=0.0.1', 'plugin.version=0.0.1-beta'))
writeFileSync(traversal, manifest.replace(/node.linux-x64.url=.*$/m, 'node.linux-x64.url=https://host/../etc/passwd'))
test.after(() => rmSync(work, { recursive: true, force: true }))

const awkPath = command => spawnSync('sh', ['-c', 'command -v ' + command], { encoding: 'utf8' }).stdout.trim()

test('manifest validator accepts a valid manifest', () => {
  const r = run([good])
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('manifest validator rejects a bad version and a traversal URL', () => {
  for (const file of [bad, traversal]) {
    const r = run([file])
    assert.notEqual(r.status, 0, "accepted: " + file)
    assert.match(r.stderr, /invalid manifest: /)
  }
})

test('manifest validator survives BWK-style awk (no slash inside a bracket class)', t => {
  const busybox = awkPath('busybox')
  if (!busybox) return t.skip('busybox not installed')
  const shim = join(work, 'shim')
  mkdirSync(shim, { recursive: true })
  symlinkSync(busybox, join(shim, 'awk'))
  const r = spawnSync('bash', [fixture, installer, good], {
    encoding: 'utf8',
    env: { ...process.env, PATH: shim + ':' + process.env.PATH }
  })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.doesNotMatch(r.stderr, /bad regex|nonterminated/i)
})

test('a broken awk is reported as a validator failure, not as a bad manifest', () => {
  const shim = join(work, 'shimfail')
  mkdirSync(shim, { recursive: true })
  const fake = join(shim, 'awk')
  writeFileSync(fake, '#!/bin/sh\nprintf "awk: cannot compile\n" >&2\nexit 2\n')
  chmodSync(fake, 0o755)
  const r = spawnSync('bash', [fixture, installer, good], {
    encoding: 'utf8',
    env: { ...process.env, PATH: shim + ':' + process.env.PATH }
  })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /awk завершился с кодом 2/)
  assert.doesNotMatch(r.stderr, /invalid manifest: /)
})
