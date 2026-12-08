#!/usr/bin/env bash
# Build and validate a complete candidate before replacing a previous kit.
# Usage: build-kit.sh [--out DIR]
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
OUT_DIR="$PLUGIN_DIR/dist/kit"
fail() { printf 'build-kit: %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
    case "$1" in
        --out) [ $# -ge 2 ] || fail '--out requires a directory'; OUT_DIR="$2"; shift 2 ;;
        --out=*) OUT_DIR="${1#*=}"; shift ;;
        *) fail "unknown argument: $1" ;;
    esac
done
REPO_DIR="$(git -C "$PLUGIN_DIR" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$PLUGIN_DIR")"

# Refuse source trees, their ancestors, symlinks and unrelated existing data.
# A previous kit is identified by its required regular files, not its basename.
OUT_DIR="$(python3 - "$OUT_DIR" "$PLUGIN_DIR" "$REPO_DIR" <<'PY'
import os, sys
from pathlib import Path
raw, plugin, repo = sys.argv[1:]
def reject(message):
    sys.exit('build-kit: unsafe --out: ' + message)
if not raw or raw in ('.', '..') or '..' in Path(raw).parts:
    reject('empty, current or parent path')
requested = Path(os.path.abspath(raw))
for part in (requested, *requested.parents):
    if part.is_symlink():
        reject('symlink component: ' + str(part))
out, plugin, repo, home = requested.resolve(), Path(plugin).resolve(), Path(repo).resolve(), Path.home().resolve()
if out in (Path('/'), home, plugin, repo) or out in plugin.parents or out in repo.parents or out in home.parents:
    reject('root, home, source or ancestor')
if (out == repo or repo in out.parents) and out != plugin / 'dist/kit':
    reject('only dist/kit may be replaced inside the repository')
if out.exists():
    if not out.is_dir():
        reject('not a directory')
    if any(out.iterdir()):
        for name in ('install.sh', 'install.ps1', 'manifest.txt', 'SHA256SUMS'):
            path = out / name
            if path.is_symlink() or not path.is_file():
                reject('existing directory is not a kit')
print(out)
PY
)"

PARENT="$(dirname "$OUT_DIR")"
mkdir -p "$PARENT"
LOCK="$PARENT/.$(basename "$OUT_DIR").build-lock"
mkdir "$LOCK" 2>/dev/null || fail "build already active (or stale lock): $LOCK"
CANDIDATE=''
BACKUP=''
cleanup() {
    local status=$?
    trap - EXIT INT TERM
    if [ -n "$BACKUP" ] && [ -d "$BACKUP" ]; then
        if [ ! -e "$OUT_DIR" ]; then
            mv "$BACKUP" "$OUT_DIR" || printf 'build-kit: restore previous kit manually from %s\n' "$BACKUP" >&2
        elif [ "$status" -eq 0 ]; then
            rm -rf "$BACKUP"
        else
            printf 'build-kit: previous kit retained at %s\n' "$BACKUP" >&2
        fi
    fi
    [ -z "$CANDIDATE" ] || rm -rf "$CANDIDATE"
    rmdir "$LOCK" || true
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "build-kit: failed at line %s (exit %s)\n" "$LINENO" "$?" >&2' ERR
CANDIDATE="$(mktemp -d "$PARENT/.verme-kit.XXXXXXXX")"
WORK="$CANDIDATE/.work"
mkdir "$WORK"
VERSION="$(node -p 'require(process.argv[1]).version' "$PLUGIN_DIR/package.json")"
[[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail 'invalid package version'
ARCHIVE="verme-gate-$VERSION.tar.gz"
UPDATER_DIR="$PLUGIN_DIR/../verme-updater"
[ -f "$UPDATER_DIR/package.json" ] || fail "missing updater package: $UPDATER_DIR"
UPDATER_VERSION="$(node -p 'require(process.argv[1]).version' "$UPDATER_DIR/package.json")"
[[ "$UPDATER_VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail 'invalid updater package version'
UPDATER_ARCHIVE="verme-updater-$UPDATER_VERSION.tar.gz"

validate_package() {
    python3 - "$1" "$2" "$3" <<'PY'
import json, sys, tarfile
from pathlib import PurePosixPath
archive, expected_name, version = sys.argv[1:]
with tarfile.open(archive, 'r:gz') as tar:
    members = {}
    for entry in tar.getmembers():
        name = entry.name
        canonical = str(PurePosixPath(name))
        parts = PurePosixPath(name).parts
        # Accept a directory's usual trailing slash, never extraction aliases.
        valid = (name == canonical or (entry.isdir() and name == canonical + '/'))
        valid = valid and '\\' not in name and parts and parts[0] == 'package' and '..' not in parts
        if not valid:
            sys.exit('build-kit: noncanonical or unsafe archive member: ' + name)
        if not (entry.isfile() or entry.isdir()) or canonical in members:
            sys.exit('build-kit: link, special or duplicate archive member: ' + name)
        members[canonical] = entry
    for name in ('package/package.json', 'package/index.js'):
        if name not in members or not members[name].isfile() or not members[name].size:
            sys.exit('build-kit: required archive entry missing: ' + name)
    package = json.load(tar.extractfile('package/package.json'))
    if package.get('name') != expected_name or package.get('version') != version or package.get('main') not in ('index.js', './index.js'):
        sys.exit('build-kit: package name, version or entrypoint mismatch: ' + expected_name)
PY
}

# Плагин пакуется в собственной staging-директории: у gate и updater одинаковый
# корень архива (package/), общий WORK они бы затёрли.
pack_plugin() {
    local dir="$1" name="$2" ver="$3" stage="$4" dest="$5" tarball
    tarball="$stage/$name-$ver.tgz"
    printf 'building %s %s\n' "$name" "$ver"
    ( cd "$dir" && npm pack --silent --pack-destination "$stage" >/dev/null )
    validate_package "$tarball" "$name" "$ver"
    tar -xzf "$tarball" -C "$stage"
    "$TAR" --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -C "$stage" -cf - package \
        | gzip -n -9 > "$dest"
    validate_package "$dest" "$name" "$ver"
}

# GNU tar is required for reproducible owner/order/mtime. On macOS use gtar.
TAR=tar
if [ "$(uname -s)" = Darwin ] && command -v gtar >/dev/null 2>&1; then TAR=gtar; fi
[ -f "$PLUGIN_DIR/portable/install.html" ] && [ ! -L "$PLUGIN_DIR/portable/install.html" ] \
    && [ -s "$PLUGIN_DIR/portable/install.html" ] || fail "missing, empty or linked portable/install.html"
mkdir -p "$WORK/gate" "$WORK/updater"
pack_plugin "$PLUGIN_DIR" verme-gate "$VERSION" "$WORK/gate" "$CANDIDATE/$ARCHIVE"
pack_plugin "$UPDATER_DIR" verme-updater "$UPDATER_VERSION" "$WORK/updater" "$CANDIDATE/$UPDATER_ARCHIVE"
cp "$PLUGIN_DIR/portable/install.sh" "$CANDIDATE/install.sh"
cp "$PLUGIN_DIR/portable/install.ps1" "$CANDIDATE/install.ps1"
cp "$PLUGIN_DIR/portable/install.html" "$CANDIDATE/install.html"
# Диагностический архив для поддержки едет рядом с установщиком: скрипт ищет kit по $PSScriptRoot.
cp "$PLUGIN_DIR/portable/support.ps1" "$CANDIDATE/support.ps1"
if [ -f "$PLUGIN_DIR/portable/ПРОЧТИ-МЕНЯ.txt" ]; then
    cp "$PLUGIN_DIR/portable/ПРОЧТИ-МЕНЯ.txt" "$CANDIDATE/ПРОЧТИ-МЕНЯ.txt"
fi

# Only the candidate manifest is derived; building never rewrites source pins.
python3 - "$PLUGIN_DIR/portable/manifest.txt" "$CANDIDATE" "$VERSION" "$ARCHIVE" "$UPDATER_VERSION" "$UPDATER_ARCHIVE" <<'PY'
import hashlib, json, re, sys
from pathlib import Path
source, directory, version, archive, updater_version, updater_archive = sys.argv[1:]
kit = Path(directory)
fields = {}
for line in Path(source).read_text(encoding='utf-8').splitlines():
    if not line or line.startswith('#'):
        continue
    key, sep, value = line.partition('=')
    if not sep or key in fields or not re.fullmatch(r'[a-z0-9.-]+', key) or not value:
        sys.exit('build-kit: malformed or duplicate manifest key: ' + key)
    fields[key] = value
for key in ('installer', 'plugin.version', 'plugin.file', 'plugin.sha256', 'updater.version', 'updater.file',
            'updater.sha256', 'node.version', 'pnpm.version', 'dsh.version', 'pnpm.package', 'dsh.package'):
    if key not in fields:
        sys.exit('build-kit: missing manifest key: ' + key)
if not re.fullmatch(r'[1-9][0-9]*', fields['installer']):
    sys.exit('build-kit: invalid installer revision')
for key in ('node.version', 'pnpm.version', 'dsh.version'):
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?', fields[key]):
        sys.exit('build-kit: unsafe runtime version: ' + key)
for platform in ('linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win-x64'):
    prefix = 'node.' + platform
    if not re.fullmatch(r'[a-fA-F0-9]{64}', fields.get(prefix + '.sha256', '')):
        sys.exit('build-kit: missing or invalid runtime hash: ' + prefix)
    if not fields.get(prefix + '.url', '').startswith('https://') or fields.get(prefix + '.kind') not in ('tar.xz', 'zip'):
        sys.exit('build-kit: missing runtime URL/kind: ' + prefix)
fields.update({'plugin.version': version, 'plugin.file': archive, 'plugin.sha256': hashlib.sha256((kit / archive).read_bytes()).hexdigest()})
fields.update({'updater.version': updater_version, 'updater.file': updater_archive,
               'updater.sha256': hashlib.sha256((kit / updater_archive).read_bytes()).hexdigest()})
(kit / 'manifest.txt').write_text(''.join(k + '=' + v + '\n' for k, v in fields.items()), encoding='utf-8')
data = {}
for key, value in fields.items():
    node = data
    parts = key.split('.')
    for part in parts[:-1]:
        node = node.setdefault(part, {})
    node[parts[-1]] = value
(kit / 'manifest.json').write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
ps = kit / 'install.ps1'
body = ps.read_bytes()
if not body:
    sys.exit('build-kit: empty PowerShell installer')
if not body.startswith(b'\xef\xbb\xbf'):
    ps.write_bytes(b'\xef\xbb\xbf' + body)
if not (kit / 'install.sh').read_bytes().startswith(b'#!/'):
    sys.exit('build-kit: invalid shell installer')
names = [archive, updater_archive, 'install.sh', 'install.ps1', 'install.html', 'support.ps1', 'manifest.txt']
if (kit / 'ПРОЧТИ-МЕНЯ.txt').is_file():
    names.append('ПРОЧТИ-МЕНЯ.txt')
(kit / 'SHA256SUMS').write_text(''.join(hashlib.sha256((kit / name).read_bytes()).hexdigest() + '  ' + name + '\n' for name in names), encoding='utf-8')
PY
chmod 755 "$CANDIDATE/install.sh"
chmod 644 "$CANDIDATE"/*
chmod 755 "$CANDIDATE/install.sh"
rm -rf "$WORK"
if [ -e "$OUT_DIR" ]; then
    BACKUP="$CANDIDATE.previous"
    mv "$OUT_DIR" "$BACKUP"
fi
mv "$CANDIDATE" "$OUT_DIR"
CANDIDATE=''
printf 'validated kit ready: %s\n' "$OUT_DIR"
