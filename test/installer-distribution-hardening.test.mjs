import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const plugin = dirname(dirname(fileURLToPath(import.meta.url)));
const sha = data => createHash('sha256').update(data).digest('hex');
const manifestTemplate = readFileSync(new URL('./fixtures/installer-manifest.txt', import.meta.url), 'utf8');
// Комплект ставит два плагина: gate и апдейтер. build-kit пакует оба пакета из
// соседних каталогов, поэтому фикстура обязана содержать второй пакет.
const UPDATER_VERSION = '1.0.0';
const OLD_UPDATER_VERSION = '0.2.0';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, ...options });
  assert.ifError(result.error);
  return result;
}
function executable(path, source) {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'verme-distribution-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const portable = join(project, 'portable');
  const bin = join(root, 'bin');
  const live = join(root, 'live');
  for (const dir of [portable, bin, live, join(root, 'transport'), join(root, 'home')]) mkdirSync(dir, { recursive: true });
  for (const script of ['build-kit.sh', 'publish-kit.sh']) {
    if (process.env.DISTRIBUTION_BASELINE) {
      assert.equal(process.env.DISTRIBUTION_BASELINE, '03efcb8');
      const baseline = run('git', ['show', '03efcb8:plugins/dsh-mcp-access/portable/' + script], { cwd: plugin });
      successful(baseline);
      writeFileSync(join(portable, script), baseline.stdout);
    } else copyFileSync(join(plugin, 'portable', script), join(portable, script));
  }
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'verme-gate', version: '1.2.3', main: 'index.js', files: ['index.js'] }));
  writeFileSync(join(project, 'index.js'), 'export const version = "1.2.3";\n');
  const updater = join(root, 'verme-updater');
  mkdirSync(updater, { recursive: true });
  writeFileSync(join(updater, 'package.json'), JSON.stringify({ name: 'verme-updater', version: UPDATER_VERSION, main: 'index.js', files: ['index.js'] }));
  writeFileSync(join(updater, 'index.js'), 'export const version = "' + UPDATER_VERSION + '";\n');
  writeFileSync(join(portable, 'install.sh'), '#!/bin/sh\necho fixture\n');
  writeFileSync(join(portable, 'install.ps1'), 'Write-Output "fixture"\n');
  writeFileSync(join(portable, 'support.ps1'), 'Write-Output "fixture support"\n');
  writeFileSync(join(portable, 'install.html'), '<!doctype html><p>Fixture guide</p>\n');
  writeFileSync(join(portable, 'manifest.txt'), manifestTemplate);
  writeFileSync(join(portable, 'ПРОЧТИ-МЕНЯ.txt'), 'fixture\n');
  const env = { ...process.env, HOME: join(root, 'home'), PATH: bin + ':' + process.env.PATH, FIXTURE: root };
  const kit = join(project, 'dist/kit');
  return { root, project, portable, bin, live, env, kit,
    build(extraEnv = {}, args = []) { return run('bash', [join(portable, 'build-kit.sh'), ...args], { env: { ...env, ...extraEnv } }); },
    publish(extraEnv = {}) { return run('bash', [join(portable, 'publish-kit.sh'), '--no-build'], { env: { ...env, ...extraEnv } }); } };
}
function successful(result) { assert.equal(result.status, 0, result.stdout + result.stderr); }
function rejected(result) { assert.notEqual(result.status, 0, result.stdout + result.stderr); }
function snapshot(path) {
  return Object.fromEntries(readdirSync(path).sort().map(name => [name, sha(readFileSync(join(path, name)))]));
}
function assertNoBuildTemps(f) {
  assert.deepEqual(readdirSync(join(f.project, 'dist')).filter(name => name !== 'kit'), []);
}
function tarFailure(f) {
  executable(join(f.bin, 'tar'), '#!/bin/bash\nfor arg in "$@"; do if [[ "$arg" = --sort=* ]]; then echo "injected tar exit 74" >&2; exit 74; fi; done\nexec /usr/bin/tar "$@"\n');
}
function installBoundaries(f) {
  // The SSH boundary executes the real remote shell in our fixture. Filesystem
  // wrappers perform real copies/renames, with one injected I/O error per run.
  const source = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = process.env.FIXTURE;
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
function event(kind, detail, operation) {
  const log = path.join(root, 'events');
  const previous = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  const index = previous.filter(line => line.startsWith(kind + ':')).length + 1;
  const id = kind + ':' + index;
  fs.appendFileSync(log, id + ' ' + detail + '\n');
  if ([process.env.FAIL_AT, process.env.FAIL_ROLLBACK].includes('before:' + id)) process.exit(74);
  operation();
  if ([process.env.FAIL_AT, process.env.FAIL_ROLLBACK].includes('after:' + id)) process.exit(74);
}
function map(text) {
  return text.replace(/\/var\/lib\/dsh-verme-gate\/static|\/tmp\//g, match =>
    match === '/tmp/' ? path.join(root, 'transport') + '/' : path.join(root, 'live'))
    .replaceAll('sudo -n ', '').replaceAll('sudo ', '');
}
function filesArgs() {
  const result = [];
  for (let i = 0; i < args.length; i++) {
    if (['-P', '-p', '-o'].includes(args[i])) { i++; continue; }
    if (args[i] === '-q') continue;
    result.push(args[i]);
  }
  return result;
}
if (tool === 'scp') {
  const items = filesArgs();
  const dest = map(items.pop().split(':').slice(1).join(':'));
  for (const src of items) {
    event('upload', path.basename(src), () => {
      const target = path.join(dest, path.basename(src));
      const data = fs.readFileSync(src);
      if (process.env.PARTIAL_UPLOAD === path.basename(src)) {
        fs.writeFileSync(target, data.subarray(0, Math.max(1, data.length >> 1)));
        process.exit(74);
      }
      fs.copyFileSync(src, target);
      if (process.env.CORRUPT_UPLOAD === path.basename(src)) fs.appendFileSync(target, 'corrupt');
    });
  }
} else if (tool === 'ssh') {
  const items = filesArgs(); items.shift();
  const result = spawnSync('/bin/bash', ['-c', map(items.join(' '))], {
    input: map(fs.readFileSync(0, 'utf8')), encoding: 'utf8',
    env: { ...process.env, REMOTE_SIM: '1' }
  });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  process.exit(result.status ?? 1);
} else if (tool === 'curl') {
  const url = args.find(arg => arg.startsWith('https://'));
  const src = path.join(root, 'live', decodeURIComponent(new URL(url).pathname.split('/').pop()));
  const outAt = args.findIndex(arg => arg === '-o' || arg === '--output');
  if (!fs.existsSync(src)) process.exit(22);
  if (outAt >= 0 && args[outAt + 1] !== '/dev/null') fs.copyFileSync(src, args[outAt + 1]);
  if (args.includes('-w')) process.stdout.write('200');
} else {
  function execute() {
    const result = spawnSync('/bin/' + tool, args, { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  const operands = args.filter(arg => !arg.startsWith('-'));
  const rollback = operands[0]?.includes('/previous/') || operands[0]?.includes('/restore-') || (tool === 'rm' && args[0] === '-f');
  if (process.env.REMOTE_SIM === '1' && (tool !== 'rm' || rollback)) event(rollback ? 'rollback' : 'io', tool + ' ' + args.join(' '), execute);
  else execute();
}
`;
  for (const tool of ['scp', 'ssh', 'curl', 'cp', 'mv', 'ln', 'rm']) executable(join(f.bin, tool), source);
}
function installOldRelease(f) {
  const oldArchive = 'verme-gate-1.2.2.tar.gz';
  const payload = join(f.root, 'old-package');
  mkdirSync(join(payload, 'package'), { recursive: true });
  writeFileSync(join(payload, 'package/package.json'), JSON.stringify({ name: 'verme-gate', version: '1.2.2', main: 'index.js' }));
  writeFileSync(join(payload, 'package/index.js'), 'export const old = true;\n');
  successful(run('/usr/bin/tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '-czf', join(f.live, oldArchive), '-C', payload, 'package']));
  const oldUpdaterArchive = 'verme-updater-' + OLD_UPDATER_VERSION + '.tar.gz';
  const updaterPayload = join(f.root, 'old-updater-package');
  mkdirSync(join(updaterPayload, 'package'), { recursive: true });
  writeFileSync(join(updaterPayload, 'package/package.json'), JSON.stringify({ name: 'verme-updater', version: OLD_UPDATER_VERSION, main: 'index.js' }));
  writeFileSync(join(updaterPayload, 'package/index.js'), 'export const oldUpdater = true;\n');
  successful(run('/usr/bin/tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '-czf', join(f.live, oldUpdaterArchive), '-C', updaterPayload, 'package']));
  const data = readFileSync(join(f.live, oldArchive));
  const updaterData = readFileSync(join(f.live, oldUpdaterArchive));
  writeFileSync(join(f.live, 'manifest.txt'), manifestTemplate
    .replace(/^plugin.version=.*$/m, 'plugin.version=1.2.2')
    .replace(/^plugin.file=.*$/m, 'plugin.file=' + oldArchive)
    .replace(/^plugin.sha256=.*$/m, 'plugin.sha256=' + sha(data))
    .replace(/^updater.version=.*$/m, 'updater.version=' + OLD_UPDATER_VERSION)
    .replace(/^updater.file=.*$/m, 'updater.file=' + oldUpdaterArchive)
    .replace(/^updater.sha256=.*$/m, 'updater.sha256=' + sha(updaterData)));
  writeFileSync(join(f.live, 'install.sh'), '#!/bin/sh\necho old\n');
  writeFileSync(join(f.live, 'install.ps1'), 'Write-Output old\n');
  writeFileSync(join(f.live, 'support.ps1'), 'Write-Output old support\n');
  writeFileSync(join(f.live, 'install.html'), '<!doctype html><p>Old fixture guide</p>\n');
  writeFileSync(join(f.live, 'ПРОЧТИ-МЕНЯ.txt'), 'old readme\n');
  const names = readdirSync(f.live);
  writeFileSync(join(f.live, 'SHA256SUMS'), names.map(name => sha(readFileSync(join(f.live, name))) + '  ' + name + '\n').join(''));
  return readFileSync(join(f.live, 'manifest.txt'), 'utf8');
}
function assertReleaseUsable(f) {
  successful(run('sha256sum', ['-c', 'SHA256SUMS'], { cwd: f.live }));
  const manifest = Object.fromEntries(readFileSync(join(f.live, 'manifest.txt'), 'utf8').trim().split('\n').map(line => line.split('=')));
  const checked = readFileSync(join(f.live, 'SHA256SUMS'), 'utf8').trim().split('\n').map(line => line.slice(66));
  for (const name of [manifest['plugin.file'], manifest['updater.file'], 'manifest.txt', 'install.sh', 'install.ps1',
    'support.ps1']) assert.ok(checked.includes(name), 'public checksum missing: ' + name);
  if (existsSync(join(f.live, 'install.html'))) assert.ok(checked.includes('install.html'));
  if (existsSync(join(f.live, 'ПРОЧТИ-МЕНЯ.txt'))) assert.ok(checked.includes('ПРОЧТИ-МЕНЯ.txt'));
  for (const [prefix, packageName] of [['plugin', 'verme-gate'], ['updater', 'verme-updater']]) {
    const archive = join(f.live, manifest[prefix + '.file']);
    assert.equal(sha(readFileSync(archive)), manifest[prefix + '.sha256'], prefix + ' archive bytes drifted');
    const result = run('/usr/bin/tar', ['-xOzf', archive, 'package/package.json']);
    successful(result);
    const packageJson = JSON.parse(result.stdout);
    assert.equal(packageJson.name, packageName);
    assert.equal(packageJson.version, manifest[prefix + '.version']);
    successful(run('/usr/bin/tar', ['-xOzf', archive, 'package/index.js']));
  }
}
function clearRemote(f) {
  for (const name of readdirSync(f.live)) rmSync(join(f.live, name), { recursive: true, force: true });
  for (const name of readdirSync(join(f.root, 'transport'))) rmSync(join(f.root, 'transport', name), { recursive: true, force: true });
  rmSync(join(f.root, 'events'), { force: true });
}


function coherentKit(f) {
  const manifest = join(f.kit, 'manifest.txt');
  let text = readFileSync(manifest, 'utf8');
  for (const prefix of ['plugin', 'updater']) {
    const archive = text.split('\n').find(line => line.startsWith(prefix + '.file=')).split('=')[1];
    text = text.replace(new RegExp('^' + prefix + '\\.sha256=.*$', 'm'),
      prefix + '.sha256=' + sha(readFileSync(join(f.kit, archive))));
  }
  writeFileSync(manifest, text);
  const data = {};
  for (const line of readFileSync(manifest, 'utf8').trim().split('\n')) {
    const [key, value] = line.split('='); let node = data;
    const parts = key.split('.');
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    node[parts.at(-1)] = value;
  }
  writeFileSync(join(f.kit, 'manifest.json'), JSON.stringify(data));
  writeFileSync(join(f.kit, 'SHA256SUMS'), readdirSync(f.kit)
    .filter(name => !['manifest.json', 'SHA256SUMS'].includes(name))
    .map(name => sha(readFileSync(join(f.kit, name))) + '  ' + name + '\n').join(''));
}
function aliasArchive(path, alias) {
  successful(run('python3', ['-c', String.raw`
import io, json, sys, tarfile
with tarfile.open(sys.argv[1], 'w:gz') as tar:
    directory = tarfile.TarInfo('package/')
    directory.type = tarfile.DIRTYPE
    directory.mode = 0o755
    tar.addfile(directory)
    for name, data in [('package/package.json', json.dumps(dict(name='verme-gate', version='1.2.3', main='index.js')).encode()), ('package/index.js', b'fixture'), (sys.argv[2], json.dumps(dict(name='verme-gate', version='9.9.9', main='index.js')).encode())]:
        member = tarfile.TarInfo(name)
        member.size = len(data)
        tar.addfile(member, io.BytesIO(data))
`, path, alias]));
}
for (const mode of ['build', 'publish']) {
  test(mode + ' rejects extraction aliases and duplicate archive members', async t => {
    for (const alias of ['package/./package.json', 'package//package.json', 'package\\package.json', 'package/sub\\..\\package.json', 'package/package.json', './package/package.json', 'package/package.json/']) {
      await t.test(alias, t => {
        const f = fixture(t); successful(f.build());
        const previous = snapshot(f.kit);
        const archive = join(f.root, 'alias.tgz'); aliasArchive(archive, alias);
        if (alias === 'package/./package.json') {
          const extracted = join(f.root, 'extracted'); mkdirSync(extracted);
          successful(run('/usr/bin/tar', ['-xzf', archive, '-C', extracted]));
          assert.equal(JSON.parse(readFileSync(join(extracted, 'package/package.json'))).version, '9.9.9');
        }
        if (mode === 'build') {
          executable(join(f.bin, 'npm'), '#!/bin/bash\nwhile [ "$1" != --pack-destination ]; do shift; done\n/bin/cp "$FIXTURE/alias.tgz" "$2/verme-gate-1.2.3.tgz"\n');
          const result = f.build(); rejected(result);
          assert.match(result.stderr, /archive member/);
          assert.deepEqual(snapshot(f.kit), previous); assertNoBuildTemps(f);
        } else {
          copyFileSync(archive, join(f.kit, 'verme-gate-1.2.3.tar.gz')); coherentKit(f);
          installBoundaries(f); installOldRelease(f);
          const result = f.publish(); rejected(result);
          assert.match(result.stderr, /archive member/);
          assert.equal(existsSync(join(f.root, 'events')), false);
          assertReleaseUsable(f);
        }
      });
    }
  });
}

test('build rejects tar exit 74 and preserves the previous verified kit', t => {
  const f = fixture(t);
  successful(f.build());
  const previous = snapshot(f.kit);
  tarFailure(f);
  const result = f.build();
  rejected(result);
  assert.match(result.stderr, /74|tar|ошибка|error/i);
  assert.deepEqual(snapshot(f.kit), previous);
  assertNoBuildTemps(f);
});

test('build rejects a package without its entrypoint without destroying prior output', t => {
  const f = fixture(t);
  successful(f.build());
  const previous = snapshot(f.kit);
  rmSync(join(f.project, 'index.js'));
  rejected(f.build());
  assert.deepEqual(snapshot(f.kit), previous);
  assertNoBuildTemps(f);
});

test('build rejects a missing package.json after extraction and preserves prior output', t => {
  const f = fixture(t); successful(f.build());
  const previous = snapshot(f.kit);
  executable(join(f.bin, 'tar'), '#!/bin/bash\nset -e\n/usr/bin/tar "$@"\nif [ "$1" = -xzf ]; then\n  while [ "$#" -gt 0 ]; do\n    if [ "$1" = -C ]; then /bin/rm -- "$2/package/package.json"; break; fi\n    shift\n  done\nfi\n');
  rejected(f.build());
  assert.deepEqual(snapshot(f.kit), previous);
  assertNoBuildTemps(f);
});

test('build restores the prior kit if the candidate rename fails', t => {
  const f = fixture(t); successful(f.build());
  const previous = snapshot(f.kit);
  executable(join(f.bin, 'mv'), '#!/bin/bash\nif [ "$2" = "' + f.kit + '" ] && [ ! -e "$FIXTURE/rename-failed" ]; then touch "$FIXTURE/rename-failed"; exit 74; fi\nexec /bin/mv "$@"\n');
  rejected(f.build());
  assert.deepEqual(snapshot(f.kit), previous);
  assertNoBuildTemps(f);
});

test('build validates output paths before invoking package tools', t => {
  const f = fixture(t);
  const marker = join(f.root, 'unexpected-package-tool');
  for (const tool of ['npm', 'rm']) executable(join(f.bin, tool), '#!/bin/sh\ntouch "' + marker + '"\nexit 74\n');
  const unrelated = join(f.root, 'unrelated'); mkdirSync(unrelated);
  writeFileSync(join(unrelated, 'keep'), 'keep');
  for (const target of ['/', f.env.HOME, f.project, f.portable, join(f.project, '..'), unrelated, '']) {
    rejected(f.build({}, ['--out', target]));
    assert.equal(existsSync(marker), false, 'unsafe output reached npm: ' + target);
    assert.equal(readFileSync(join(unrelated, 'keep'), 'utf8'), 'keep');
  }
});

test('build writes a self-consistent kit without changing the source manifest', t => {
  const f = fixture(t);
  const original = readFileSync(join(f.portable, 'manifest.txt'));
  successful(f.build());
  assert.deepEqual(readFileSync(join(f.portable, 'manifest.txt')), original);
  const fields = Object.fromEntries(readFileSync(join(f.kit, 'manifest.txt'), 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.equal(fields['plugin.version'], '1.2.3');
  assert.equal(fields['plugin.sha256'], sha(readFileSync(join(f.kit, fields['plugin.file']))));
  assert.equal(fields['updater.version'], UPDATER_VERSION);
  assert.equal(fields['updater.file'], 'verme-updater-' + UPDATER_VERSION + '.tar.gz');
  assert.equal(fields['updater.sha256'], sha(readFileSync(join(f.kit, fields['updater.file']))));
  assert.deepEqual([...readFileSync(join(f.kit, 'install.ps1')).subarray(0, 3)], [239, 187, 191]);
  successful(run('sha256sum', ['-c', 'SHA256SUMS'], { cwd: f.kit }));
});

test('build copies the guide byte-for-byte and includes it in SHA256SUMS', t => {
  const f = fixture(t);
  successful(f.build());
  const source = readFileSync(join(f.portable, 'install.html'));
  assert.deepEqual(readFileSync(join(f.kit, 'install.html')), source);
  assert.ok(readFileSync(join(f.kit, 'SHA256SUMS'), 'utf8').split('\n').includes(sha(source) + '  install.html'));
});

test('build rejects a missing or empty guide without replacing the prior kit', t => {
  const f = fixture(t); successful(f.build());
  const previous = snapshot(f.kit);
  const page = join(f.portable, 'install.html');
  for (const invalidate of [() => rmSync(page), () => writeFileSync(page, '')]) {
    invalidate();
    const result = f.build(); rejected(result);
    assert.match(result.stderr, /install\.html/);
    assert.deepEqual(snapshot(f.kit), previous);
    assertNoBuildTemps(f);
  }
});

test('publish rejects a stale guide or missing guide checksum before transport', t => {
  const f = fixture(t); successful(f.build()); installBoundaries(f);
  const sums = join(f.kit, 'SHA256SUMS');
  const original = readFileSync(sums, 'utf8');
  writeFileSync(sums, original.split('\n').filter(line => !line.endsWith('  install.html')).join('\n'));
  const incomplete = f.publish(); rejected(incomplete);
  assert.match(incomplete.stderr, /incomplete SHA256SUMS/);
  writeFileSync(sums, original);
  writeFileSync(join(f.portable, 'install.html'), '<!doctype html><p>Updated guide</p>');
  const stale = f.publish(); rejected(stale);
  assert.match(stale.stderr, /install\.html.*does not match/);
  assert.equal(existsSync(join(f.root, 'events')), false);
});

test('publish rejects a missing or inconsistent archive before transport', async t => {
  for (const fault of ['missing-package-json', 'missing-entrypoint', 'wrong-version', 'bad-sha', 'bad-installer', 'duplicate-manifest']) {
    await t.test(fault, t => {
      const f = fixture(t); successful(f.build()); installBoundaries(f); installOldRelease(f);
      const archive = join(f.kit, 'verme-gate-1.2.3.tar.gz');
      if (fault.startsWith('missing-') || fault === 'wrong-version') {
        const payload = join(f.root, 'bad-package'); mkdirSync(join(payload, 'package'), { recursive: true });
        if (fault !== 'missing-package-json') writeFileSync(join(payload, 'package/package.json'), JSON.stringify({ name: 'verme-gate', version: fault === 'wrong-version' ? '9.9.9' : '1.2.3', main: 'index.js' }));
        if (fault !== 'missing-entrypoint') writeFileSync(join(payload, 'package/index.js'), 'fixture\n');
        successful(run('/usr/bin/tar', ['-czf', archive, '-C', payload, 'package']));
        const digest = sha(readFileSync(archive));
        const path = join(f.kit, 'manifest.txt');
        writeFileSync(path, readFileSync(path, 'utf8').replace(/^plugin.sha256=.*$/m, 'plugin.sha256=' + digest));
        const sums = readdirSync(f.kit).filter(name => name !== 'SHA256SUMS' && name !== 'manifest.json').map(name => sha(readFileSync(join(f.kit, name))) + '  ' + name + '\n').join('');
        writeFileSync(join(f.kit, 'SHA256SUMS'), sums);
      } else if (fault === 'bad-sha') writeFileSync(archive, 'not an archive');
      else if (fault === 'bad-installer') writeFileSync(join(f.kit, 'install.sh'), 'tampered');
      else writeFileSync(join(f.kit, 'manifest.txt'), readFileSync(join(f.kit, 'manifest.txt'), 'utf8') + 'plugin.version=1.2.3\n');
      rejected(f.publish());
      assert.equal(existsSync(join(f.root, 'events')), false, 'invalid kit reached transport');
      assertReleaseUsable(f);
    });
  }
});

test('publish restores every supporting public file on precommit failure', t => {
  const f = fixture(t); successful(f.build()); installBoundaries(f); installOldRelease(f);
  successful(f.publish());
  const commit = readFileSync(join(f.root, 'events'), 'utf8').trim().split('\n').find(line => /io:.*mv .*manifest.txt/.test(line)).split(' ')[0];
  clearRemote(f); const old = installOldRelease(f);
  const result = f.publish({ FAIL_AT: 'before:' + commit }); rejected(result);
  assert.match(result.stderr, /remote stage manifest-commit failed/);
  assert.equal(readFileSync(join(f.live, 'manifest.txt'), 'utf8'), old);
  assertReleaseUsable(f);
});

test('publish keeps a usable committed release across partial uploads and every remote copy/rename failure', t => {
  const f = fixture(t); successful(f.build()); installBoundaries(f);
  const old = installOldRelease(f);
  successful(f.publish());
  assert.deepEqual(readFileSync(join(f.live, 'install.html')), readFileSync(join(f.kit, 'install.html')));
  assertReleaseUsable(f);
  const events = readFileSync(join(f.root, 'events'), 'utf8').trim().split('\n');
  const operations = events.filter(line => line.startsWith('io:'));
  assert.ok(operations.some(line => line.includes('manifest.txt')), 'no manifest commit observed');
  assert.ok(operations.some(line => line.includes('ln ') && line.includes('verme-gate-1.2.3.tar.gz')), 'archive was not installed immutably');
  const commit = operations.findIndex(line => /mv .*manifest.txt/.test(line));
  assert.equal(commit, operations.length - 1, 'manifest must be the last remote mutation');
  let faultCases = 0;
  for (const line of events) {
    const id = line.split(' ')[0];
    for (const when of ['before', 'after']) {
      clearRemote(f); installOldRelease(f);
      const result = f.publish({ FAIL_AT: when + ':' + id });
      rejected(result);
      assertReleaseUsable(f);
      const isCommitted = id === operations[commit].split(' ')[0] && when === 'after';
      assert.equal(readFileSync(join(f.live, 'manifest.txt'), 'utf8') === old, !isCommitted, when + ':' + id);
      assert.deepEqual(readdirSync(f.live).filter(name => name.startsWith('.')), [], 'remote temporary state leaked');
      assert.deepEqual(readdirSync(join(f.root, 'transport')), [], 'upload temporary state leaked');
      assert.ok(existsSync(join(f.live, 'verme-gate-1.2.2.tar.gz')), 'immutable old archive deleted');
      faultCases++;
    }
  }
  t.diagnostic(events.length + ' upload/copy/rename/link operations, ' + faultCases + ' before/after failures');
  const uploads = readdirSync(f.kit).filter(name => name !== 'manifest.json');
  for (const name of uploads) {
    for (const fault of ['PARTIAL_UPLOAD', 'CORRUPT_UPLOAD']) {
      clearRemote(f); installOldRelease(f);
      rejected(f.publish({ [fault]: name }));
      assert.equal(readFileSync(join(f.live, 'manifest.txt'), 'utf8'), old);
      assertReleaseUsable(f);
    }
  }
  t.diagnostic(uploads.length + ' partial uploads and ' + uploads.length + ' corrupted uploads');
});


test('publish retains complete recovery snapshots on every compensation error', async t => {
  for (const state of ['complete', 'missing-readme', 'fresh']) {
    await t.test(state, t => {
      const f = fixture(t); successful(f.build()); installBoundaries(f);
      function prepare() {
        clearRemote(f);
        if (state === 'fresh') return {};
        installOldRelease(f);
        if (state === 'missing-readme') {
          rmSync(join(f.live, 'ПРОЧТИ-МЕНЯ.txt'));
          const names = readdirSync(f.live).filter(name => name !== 'SHA256SUMS');
          writeFileSync(join(f.live, 'SHA256SUMS'), names.map(name => sha(readFileSync(join(f.live, name))) + '  ' + name + '\n').join(''));
        }
        return snapshot(f.live);
      }
      prepare(); successful(f.publish());
      const commit = readFileSync(join(f.root, 'events'), 'utf8').trim().split('\n')
        .find(line => /io:.*mv .*manifest.txt/.test(line)).split(' ')[0];
      const prior = prepare();
      rejected(f.publish({ FAIL_AT: 'before:' + commit }));
      const operations = readFileSync(join(f.root, 'events'), 'utf8').trim().split('\n')
        .filter(line => line.startsWith('rollback:'));
      assert.ok(operations.length >= 4, 'compensation operations not observed');
      for (const [name, hash] of Object.entries(prior)) assert.equal(sha(readFileSync(join(f.live, name))), hash);
      if (state !== 'fresh') assertReleaseUsable(f);
      else assert.deepEqual(readdirSync(f.live).sort(), ['verme-gate-1.2.3.tar.gz', 'verme-updater-' + UPDATER_VERSION + '.tar.gz']);
      let cases = 0;
      for (const operation of operations) {
        const id = operation.split(' ')[0];
        for (const when of ['before', 'after']) {
          prepare();
          const result = f.publish({ FAIL_AT: 'before:' + commit, FAIL_ROLLBACK: when + ':' + id });
          rejected(result);
          assert.match(result.stderr, /RECOVERY REQUIRED: supporting-file rollback failed; snapshot .*\/previous; publication lock retained:/);
          assert.doesNotMatch(result.stdout, /published:/);
          const retained = readdirSync(f.live).filter(name => name.startsWith('.publish.') );
          assert.equal(retained.length, 1);
          assert.ok(existsSync(join(f.live, '.publish-lock')));
          const backup = join(f.live, retained[0], 'previous');
          const support = ['install.sh', 'install.ps1', 'install.html', 'support.ps1', 'SHA256SUMS', 'ПРОЧТИ-МЕНЯ.txt'];
          assert.deepEqual(snapshot(backup), Object.fromEntries(Object.entries(prior).filter(([name]) => support.includes(name))));
          if (state !== 'fresh') {
            assert.equal(sha(readFileSync(join(f.live, 'verme-gate-1.2.2.tar.gz'))), prior['verme-gate-1.2.2.tar.gz']);
            assert.equal(sha(readFileSync(join(f.live, 'manifest.txt'))), prior['manifest.txt']);
          }
          // Execute the documented manual recovery from retained, unconsumed data.
          for (const name of support) {
            if (existsSync(join(backup, name))) copyFileSync(join(backup, name), join(f.live, name));
            else rmSync(join(f.live, name), { force: true });
          }
          if (state !== 'fresh') assertReleaseUsable(f);
          else assert.equal(existsSync(join(f.live, 'manifest.txt')), false);
          cases++;
        }
      }
      t.diagnostic(state + ': ' + operations.length + ' compensation operations, ' + cases + ' before/after recovery failures');
    });
  }
});

test('publish refuses to replace an existing immutable archive with different bytes', t => {
  const f = fixture(t); successful(f.build()); installBoundaries(f); const old = installOldRelease(f);
  const path = join(f.live, 'verme-gate-1.2.3.tar.gz'); writeFileSync(path, 'reserved immutable bytes');
  const result = f.publish();
  rejected(result);
  assert.match(result.stdout + result.stderr, /verme-gate-1\.2\.3\.tar\.gz: FAILED/);
  assert.match(result.stderr, /remote stage archive-install failed/);
  assert.equal(readFileSync(path, 'utf8'), 'reserved immutable bytes');
  assert.equal(readFileSync(join(f.live, 'manifest.txt'), 'utf8'), old);
  assertReleaseUsable(f);
});

// Второй архив проходит те же проверки целостности, что и первый: и в build,
// и в publish. Иначе комплект мог бы опубликовать битый апдейтер.
test('build rejects an updater package with a foreign entrypoint', t => {
  const f = fixture(t); successful(f.build());
  const previous = snapshot(f.kit);
  writeFileSync(join(f.root, 'verme-updater/package.json'), JSON.stringify({ name: 'verme-updater', version: UPDATER_VERSION, main: 'other.js', files: ['index.js'] }));
  const result = f.build();
  rejected(result);
  assert.match(result.stderr, /package name, version or entrypoint mismatch/);
  assert.deepEqual(snapshot(f.kit), previous);
  assertNoBuildTemps(f);
});

test('publish rejects an updater archive without its entrypoint before transport', t => {
  const f = fixture(t); successful(f.build()); installBoundaries(f); installOldRelease(f);
  const payload = join(f.root, 'updater-no-entry');
  mkdirSync(join(payload, 'package'), { recursive: true });
  writeFileSync(join(payload, 'package/package.json'), JSON.stringify({ name: 'verme-updater', version: UPDATER_VERSION, main: 'index.js' }));
  successful(run('/usr/bin/tar', ['-czf', join(f.kit, 'verme-updater-' + UPDATER_VERSION + '.tar.gz'), '-C', payload, 'package']));
  coherentKit(f);
  const result = f.publish();
  rejected(result);
  assert.match(result.stderr, /required archive entry missing/);
  assert.equal(existsSync(join(f.root, 'events')), false, 'invalid kit reached transport');
  assertReleaseUsable(f);
});

test('publish rejects an updater archive whose bytes do not match the pin', t => {
  const f = fixture(t); successful(f.build()); installBoundaries(f); installOldRelease(f);
  writeFileSync(join(f.kit, 'verme-updater-' + UPDATER_VERSION + '.tar.gz'), 'tampered updater bytes');
  const result = f.publish();
  rejected(result);
  assert.match(result.stderr, /updater archive SHA256 mismatch/);
  assert.equal(existsSync(join(f.root, 'events')), false, 'invalid kit reached transport');
  assertReleaseUsable(f);
});
