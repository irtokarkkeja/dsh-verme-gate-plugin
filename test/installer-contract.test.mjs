import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Full-script contract tests: the installer itself is never mocked.
const portable = process.env.INSTALLER_CONTRACT_BASELINE || fileURLToPath(new URL('../portable/', import.meta.url))
const pwsh = process.env.PWSH || 'pwsh'
const hasPwsh = spawnSync(pwsh, ['-NoProfile', '-Command', 'exit 0']).status === 0
const manifestBase = readFileSync(new URL('./fixtures/installer-manifest.txt', import.meta.url), 'utf8')
const version = '1.2.3'
const archiveName = 'verme-gate-' + version + '.tar.gz'
// Комплект везёт два архива: gate и апдейтер. У апдейтера свой sha и своя
// версия в манифесте; установщик берёт его из того же каталога кита.
const updaterVersion = '0.3.3'
const updaterArchive = 'verme-updater-' + updaterVersion + '.tar.gz'
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'verme-installer-contract-'))
  const kit = join(dir, 'kit'), root = join(dir, 'install'), home = join(dir, 'user')
  mkdirSync(join(kit, 'package'), { recursive: true }); mkdirSync(root); mkdirSync(home)
  writeFileSync(join(kit, 'package/package.json'), JSON.stringify({ name: 'verme-gate', version, main: 'index.js' }))
  writeFileSync(join(kit, 'package/index.js'), 'export const ok = true\n')
  const packed = spawnSync('tar', ['-czf', join(kit, archiveName), 'package'], { cwd: kit, encoding: 'utf8' })
  assert.equal(packed.status, 0, packed.stderr)
  writeFileSync(join(kit, updaterArchive), 'updater fixture archive bytes')
  const sha = createHash('sha256').update(readFileSync(join(kit, archiveName))).digest('hex')
  const updaterSha = createHash('sha256').update(readFileSync(join(kit, updaterArchive))).digest('hex')
  const manifest = manifestBase.replace(/^plugin.version=.*$/m, 'plugin.version=' + version)
    .replace(/^plugin.file=.*$/m, 'plugin.file=' + archiveName).replace(/^plugin.sha256=.*$/m, 'plugin.sha256=' + sha)
    .replace(/^updater.version=.*$/m, 'updater.version=' + updaterVersion)
    .replace(/^updater.file=.*$/m, 'updater.file=' + updaterArchive)
    .replace(/^updater.sha256=.*$/m, 'updater.sha256=' + updaterSha)
  return { dir, kit, root, home, manifest, sha, updaterArchive, updaterSha }
}
function run(runtime, f, manifest = f.manifest) {
  const name = runtime === 'bash' ? 'install.sh' : 'install.ps1'
  copyFileSync(join(portable, name), join(f.kit, name)); writeFileSync(join(f.kit, 'manifest.txt'), manifest)
  const args = runtime === 'bash' ? [join(f.kit, name), '--offline', '--dry-run', '--root=' + f.root]
    : ['-NoProfile', '-File', join(f.kit, name), '-Offline', '-DryRun', '-Root', f.root]
  return spawnSync(runtime === 'bash' ? 'bash' : pwsh, args, {
    encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: f.home, USERPROFILE: f.home, LOCALAPPDATA: f.home, DSH_HOME: join(f.dir, 'unused-home'), TMPDIR: f.dir },
  })
}
for (const runtime of ['bash', 'powershell']) {
  const options = { skip: runtime === 'powershell' && !hasPwsh }
  const cases = [
    ['valid pinned offline dry-run', (f) => f.manifest, true],
    ['missing plugin checksum', (f) => f.manifest.replace(/^plugin.sha256=.*\n?/m, ''), false],
    ['empty plugin checksum', (f) => f.manifest.replace(/^plugin.sha256=.*$/m, 'plugin.sha256='), false],
    ['null plugin checksum', (f) => f.manifest.replace(/^plugin.sha256=.*$/m, 'plugin.sha256=null'), false],
    ['non-hex plugin checksum', (f) => f.manifest.replace(/^plugin.sha256=.*$/m, 'plugin.sha256=' + 'z'.repeat(64)), false],
    ['duplicate plugin version', (f) => f.manifest + '\nplugin.version=9.9.9\n', false],
    ['missing updater checksum', (f) => f.manifest.replace(/^updater.sha256=.*\n?/m, ''), false],
    ['inconsistent updater archive name', (f) => f.manifest.replace(/^updater.file=.*$/m, 'updater.file=verme-updater-9.9.9.tar.gz'), false],
    ['unsafe updater archive basename', (f) => f.manifest.replace(/^updater.file=.*$/m, 'updater.file=../../../sibling/keep.txt'), false],
    ['unsafe plugin version', (f) => f.manifest.replace(/^plugin.version=.*$/m, 'plugin.version=../../sibling').replace(/^plugin.file=.*$/m, 'plugin.file=keep.txt').replace(/^plugin.sha256=.*$/m, 'plugin.sha256=' + '0'.repeat(64)), false],
    ['unsafe archive basename', (f) => f.manifest.replace(/^plugin.file=.*$/m, 'plugin.file=../../../sibling/keep.txt'), false],
  ]
  for (const [name, mutate, success] of cases) test(runtime + ' full-script: ' + name, options, () => {
    const f = fixture()
    try {
      mkdirSync(join(f.dir, 'sibling')); const sentinel = join(f.dir, 'sibling/keep.txt'); writeFileSync(sentinel, 'USER DATA')
      const result = run(runtime, f, mutate(f))
      assert.equal(readFileSync(sentinel, 'utf8'), 'USER DATA', 'installer modified a file outside its root')
      if (success) assert.equal(result.status, 0, result.stdout + result.stderr)
      else assert.notEqual(result.status, 0, result.stdout + result.stderr)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  })
  test(runtime + ' full-script: release directory symlink cannot escape root', options, () => {
    const f = fixture()
    try {
      const outside = join(f.dir, 'outside'); mkdirSync(join(outside, version), { recursive: true })
      const sentinel = join(outside, version, archiveName); writeFileSync(sentinel, 'KEEP EXTERNAL CACHE')
      symlinkSync(outside, join(f.root, 'releases'))
      const result = run(runtime, f)
      assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP EXTERNAL CACHE')
      assert.notEqual(result.status, 0, result.stdout + result.stderr)
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  })
  test(runtime + ' full-script: dry-run does not delete existing corrupt cache', options, () => {
    const f = fixture()
    try {
      const cache = join(f.root, 'releases', version); mkdirSync(cache, { recursive: true }); writeFileSync(join(cache, archiveName), 'KEEP EXISTING CACHE')
      run(runtime, f)
      assert.equal(readFileSync(join(cache, archiveName), 'utf8'), 'KEEP EXISTING CACHE')
    } finally { rmSync(f.dir, { recursive: true, force: true }) }
  })
}
