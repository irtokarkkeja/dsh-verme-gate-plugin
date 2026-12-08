#!/usr/bin/env bash
# Publish immutable archive bytes first; manifest.txt is the only commit point.
# Usage: publish-kit.sh [--no-build]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd -P)"
KIT="$HERE/../dist/kit"
BASE="https://ai-labs.verme.ru/dsh-verme-gate/dsh"
HOST="wfm@178.236.23.247"
PORT="222"
REMOTE_DIR="/var/lib/dsh-verme-gate/static"
SSH_OPTIONS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2)
fail() { printf 'publish-kit: %s\n' "$*" >&2; exit 1; }
case "$*" in
    '') bash "$HERE/build-kit.sh" ;;
    --no-build) ;;
    *) fail 'usage: publish-kit.sh [--no-build]' ;;
esac
[ -d "$KIT" ] && [ ! -L "$KIT" ] || fail "missing kit: $KIT"
LOCAL="$(mktemp -d "${TMPDIR:-/tmp}/verme-publish.XXXXXXXX")"
TOKEN="$(basename "$LOCAL")"
[[ "$TOKEN" =~ ^verme-publish\.[A-Za-z0-9]+$ ]] || fail 'unsafe temporary token'
REMOTE_STAGE="/tmp/$TOKEN"
REMOTE_CREATED=0
cleanup() {
    local status=$?
    trap - EXIT INT TERM
    if [ "$REMOTE_CREATED" -eq 1 ]; then
        ssh "${SSH_OPTIONS[@]}" -p "$PORT" "$HOST" "rm -rf -- '$REMOTE_STAGE'" </dev/null \
            || printf 'publish-kit: remote upload cleanup failed: %s\n' "$REMOTE_STAGE" >&2
    fi
    rm -rf "$LOCAL"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "publish-kit: failed at line %s (exit %s)\n" "$LINENO" "$?" >&2' ERR
# A private snapshot prevents a concurrent build from changing validated bytes.
cp -R "$KIT" "$LOCAL/kit"
KIT="$LOCAL/kit"
# Freshness gate: --no-build must never ship a kit that is stale relative to the sources in portable/.
cmp -s "$KIT/install.sh" "$HERE/install.sh" || fail "dist/kit/install.sh does not match portable/install.sh; rebuild the kit"
cmp -s <(tail -c +4 "$KIT/install.ps1") "$HERE/install.ps1" || fail "dist/kit/install.ps1 does not match portable/install.ps1; rebuild the kit"
cmp -s "$KIT/install.html" "$HERE/install.html" || fail "dist/kit/install.html does not match portable/install.html; rebuild the kit"
cmp -s "$KIT/support.ps1" "$HERE/support.ps1" || fail "dist/kit/support.ps1 does not match portable/support.ps1; rebuild the kit"
KIT_VERSION="$(sed -n 's/^plugin.version=//p' "$KIT/manifest.txt")"
PKG_VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$HERE/../package.json" | head -1)"
[ -n "$KIT_VERSION" ] && [ "$KIT_VERSION" = "$PKG_VERSION" ] || fail "kit plugin.version ($KIT_VERSION) does not match package.json ($PKG_VERSION); rebuild the kit"

# Validate actual bytes, not merely filenames or a successful build exit status.
python3 - "$KIT" > "$LOCAL/release" <<'PY'
import hashlib, json, re, sys, tarfile
from pathlib import Path, PurePosixPath
kit = Path(sys.argv[1])
def require(condition, message):
    if not condition:
        sys.exit('publish-kit: ' + message)
def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
fields = {}
for line in (kit / 'manifest.txt').read_text(encoding='utf-8').splitlines():
    if not line or line.startswith('#'):
        continue
    key, sep, value = line.partition('=')
    require(sep and key not in fields and re.fullmatch(r'[a-z0-9.-]+', key) and value, 'malformed or duplicate manifest key: ' + key)
    fields[key] = value
for key in ('installer', 'plugin.version', 'plugin.file', 'plugin.sha256', 'updater.version', 'updater.file',
            'updater.sha256', 'node.version', 'pnpm.version', 'dsh.version', 'pnpm.package', 'dsh.package'):
    require(key in fields, 'missing manifest key: ' + key)
version, archive, expected = (fields['plugin.' + key] for key in ('version', 'file', 'sha256'))
require(re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)', version), 'invalid plugin version')
require(archive == 'verme-gate-' + version + '.tar.gz', 'unsafe or inconsistent archive name')
require(re.fullmatch(r'[a-fA-F0-9]{64}', expected), 'invalid plugin SHA256')
updater_version, updater_archive, updater_expected = (fields['updater.' + key] for key in ('version', 'file', 'sha256'))
require(re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)', updater_version), 'invalid updater version')
require(updater_archive == 'verme-updater-' + updater_version + '.tar.gz', 'unsafe or inconsistent updater archive name')
require(re.fullmatch(r'[a-fA-F0-9]{64}', updater_expected), 'invalid updater SHA256')
require(re.fullmatch(r'[1-9][0-9]*', fields['installer']), 'invalid installer revision')
for key in ('node.version', 'pnpm.version', 'dsh.version'):
    require(re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?', fields[key]), 'unsafe runtime version: ' + key)
for platform in ('linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win-x64'):
    prefix = 'node.' + platform
    require(re.fullmatch(r'[a-fA-F0-9]{64}', fields.get(prefix + '.sha256', '')), 'invalid runtime SHA256: ' + prefix)
    require(fields.get(prefix + '.url', '').startswith('https://') and fields.get(prefix + '.kind') in ('tar.xz', 'zip'), 'invalid runtime URL/kind: ' + prefix)
public = {archive, updater_archive, 'install.sh', 'install.ps1', 'install.html', 'support.ps1', 'manifest.txt'}
if (kit / 'ПРОЧТИ-МЕНЯ.txt').exists():
    public.add('ПРОЧТИ-МЕНЯ.txt')
allowed = public | {'manifest.json', 'SHA256SUMS'}
require({p.name for p in kit.iterdir()} == allowed, 'unexpected or missing kit files')
for name in allowed:
    path = kit / name
    require(path.is_file() and not path.is_symlink() and path.stat().st_size, 'missing, empty or linked file: ' + name)
require(digest(kit / archive) == expected.lower(), 'archive SHA256 mismatch')
require(digest(kit / updater_archive) == updater_expected.lower(), 'updater archive SHA256 mismatch')


def check_archive(path, package_name, package_version):
    with tarfile.open(path, 'r:gz') as tar:
        members = {}
        for entry in tar.getmembers():
            name = entry.name
            canonical = str(PurePosixPath(name))
            parts = PurePosixPath(name).parts
            # Accept a directory's usual trailing slash, never extraction aliases.
            valid = (name == canonical or (entry.isdir() and name == canonical + '/'))
            valid = valid and '\\' not in name and parts and parts[0] == 'package' and '..' not in parts
            require(valid, 'noncanonical or unsafe archive member: ' + name)
            require((entry.isfile() or entry.isdir()) and canonical not in members, 'link, special or duplicate archive member')
            members[canonical] = entry
        for name in ('package/package.json', 'package/index.js'):
            require(name in members and members[name].isfile() and members[name].size, 'required archive entry missing: ' + name)
        package = json.load(tar.extractfile('package/package.json'))
        require(package.get('name') == package_name and package.get('version') == package_version
                and package.get('main') in ('index.js', './index.js'), 'package name, version or entrypoint mismatch: ' + package_name)


check_archive(kit / archive, 'verme-gate', version)
check_archive(kit / updater_archive, 'verme-updater', updater_version)
require((kit / 'install.sh').read_bytes().startswith(b'#!/'), 'invalid shell installer')
require((kit / 'install.ps1').read_bytes().startswith(b'\xef\xbb\xbf'), 'PowerShell installer requires UTF-8 BOM for PS5.1')
checksums = {}
for line in (kit / 'SHA256SUMS').read_text(encoding='utf-8').splitlines():
    match = re.fullmatch(r'([a-fA-F0-9]{64})  (.+)', line)
    require(match is not None, 'invalid SHA256SUMS line')
    value, name = match.groups()
    require(name in public and name not in checksums, 'unsafe or duplicate checksum name')
    require(digest(kit / name) == value.lower(), 'checksum mismatch: ' + name)
    checksums[name] = value
require(set(checksums) == public, 'incomplete SHA256SUMS')
data = {}
for key, value in fields.items():
    node = data
    parts = key.split('.')
    for part in parts[:-1]:
        node = node.setdefault(part, {})
    node[parts[-1]] = value
require(json.loads((kit / 'manifest.json').read_text(encoding='utf-8')) == data, 'manifest.json disagrees with manifest.txt')
print(archive)
print(expected.lower())
print(updater_archive)
print(updater_expected.lower())
print(digest(kit / 'SHA256SUMS'))
PY
{ read -r ARCHIVE; read -r ARCHIVE_SHA; read -r UPDATER_ARCHIVE; read -r UPDATER_SHA; read -r SUMS_SHA; } < "$LOCAL/release"
FILES=("$ARCHIVE" "$UPDATER_ARCHIVE" install.sh install.ps1 install.html support.ps1 SHA256SUMS)
README=0
if [ -f "$KIT/ПРОЧТИ-МЕНЯ.txt" ]; then FILES+=(ПРОЧТИ-МЕНЯ.txt); README=1; fi
FILES+=(manifest.txt)

# All interpolated arguments are constants or validated [A-Za-z0-9.-] names.
ssh "${SSH_OPTIONS[@]}" -p "$PORT" "$HOST" "umask 077; mkdir '$REMOTE_STAGE'" </dev/null
REMOTE_CREATED=1
SOURCES=()
for file in "${FILES[@]}"; do SOURCES+=("$KIT/$file"); done
scp "${SSH_OPTIONS[@]}" -q -P "$PORT" "${SOURCES[@]}" "$HOST:$REMOTE_STAGE/"
ssh "${SSH_OPTIONS[@]}" -p "$PORT" "$HOST" \
    "sudo -n sh -s -- '$REMOTE_STAGE' '$REMOTE_DIR' '$ARCHIVE' '$ARCHIVE_SHA' '$UPDATER_ARCHIVE' '$UPDATER_SHA' '$SUMS_SHA' '$README'" <<'REMOTE'
set -eu
source=$1 destination=$2 archive=$3 archive_sha=$4 updater_archive=$5 updater_sha=$6 sums_sha=$7 readme=$8
[ -d "$destination" ] && [ ! -L "$destination" ] || { echo 'publish-kit: unsafe remote directory' >&2; exit 1; }
lock="$destination/.publish-lock"
mkdir "$lock" 2>/dev/null || { echo 'publish-kit: publication active (or stale lock)' >&2; exit 1; }
prepared=''
mutating=0
support='install.sh install.ps1 install.html support.ps1 SHA256SUMS ПРОЧТИ-МЕНЯ.txt'
stage='prepare'
cleanup_remote() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ "$status" -ne 0 ]; then printf 'publish-kit: remote stage %s failed (exit %s)\n' "$stage" "$status" >&2; fi
    recovery_failed=0
    # The retained hard link observes rename's effect even if mv reports failure
    # AFTER its syscall. A shell boolean set after mv cannot establish commit.
    if [ "$mutating" = 1 ] && ! [ "$destination/manifest.txt" -ef "$prepared/commit-manifest" ]; then
        for name in $support; do
            if [ -f "$prepared/previous/$name" ]; then
                if cp -p -- "$prepared/previous/$name" "$prepared/restore-$name"; then
                    mv -fT -- "$prepared/restore-$name" "$destination/$name" || recovery_failed=1
                else
                    recovery_failed=1
                fi
            else
                rm -f -- "$destination/$name" || recovery_failed=1
            fi
        done
    fi
    if [ "$recovery_failed" = 1 ]; then
        printf 'publish-kit: RECOVERY REQUIRED: supporting-file rollback failed; snapshot %s/previous; publication lock retained: %s\n' "$prepared" "$lock" >&2
        exit 1
    fi
    if [ -n "$prepared" ] && ! rm -rf -- "$prepared"; then
        printf 'publish-kit: cleanup failed; inspect %s; publication lock retained: %s\n' "$prepared" "$lock" >&2
        exit 1
    fi
    rmdir "$lock" || { echo 'publish-kit: publication lock cleanup failed' >&2; exit 1; }
    exit "$status"
}
trap cleanup_remote EXIT
trap 'exit 143' HUP INT TERM
prepared=$(mktemp -d "$destination/.publish.XXXXXXXX")
# Bind the checksum file to the locally validated snapshot, then verify every byte.
stage=verify-upload
( cd "$source"; printf '%s  SHA256SUMS\n' "$sums_sha" | sha256sum -c -; sha256sum -c SHA256SUMS )
for name in "$archive" "$updater_archive" install.sh install.ps1 install.html support.ps1 SHA256SUMS manifest.txt; do
    cp -- "$source/$name" "$prepared/$name"
done
if [ "$readme" = 1 ]; then cp -- "$source/ПРОЧТИ-МЕНЯ.txt" "$prepared/ПРОЧТИ-МЕНЯ.txt"; fi
( cd "$prepared"; sha256sum -c SHA256SUMS )
for name in "$archive" "$updater_archive"; do
    tar -tzf "$prepared/$name" > "$prepared/members"
    grep -Fx 'package/package.json' "$prepared/members" >/dev/null
    grep -Fx 'package/index.js' "$prepared/members" >/dev/null
done
chmod 644 "$prepared"/*
chmod 755 "$prepared/install.sh"
# link(2) is atomic and cannot overwrite an existing version, even in a race.
stage=archive-install
install_archive() {
    name=$1 sha=$2
    if [ -e "$destination/$name" ] || [ -L "$destination/$name" ]; then
        [ -f "$destination/$name" ] && [ ! -L "$destination/$name" ] || exit 1
    else
        ln -- "$prepared/$name" "$destination/$name"
    fi
    ( cd "$destination"; printf '%s  %s\n' "$sha" "$name" | sha256sum -c - )
}
install_archive "$archive" "$archive_sha"
install_archive "$updater_archive" "$updater_sha"
# Snapshot every mutable public supporting file before the first replacement.
# Keep backups as copies: failed compensation must not consume recovery data.
stage=snapshot
mkdir "$prepared/previous"
for name in $support; do
    [ ! -L "$destination/$name" ] && [ ! -d "$destination/$name" ] || exit 1
    if [ -e "$destination/$name" ]; then
        [ -f "$destination/$name" ] || exit 1
        cp -p -- "$destination/$name" "$prepared/previous/$name"
    fi
done
[ ! -L "$destination/manifest.txt" ] && [ ! -d "$destination/manifest.txt" ] || exit 1
ln -- "$prepared/manifest.txt" "$prepared/commit-manifest"
# SIGKILL/power loss cannot run this trap: retain .publish*/previous and the
# stale lock for manual recovery in that case; ordinary errors restore here.
mutating=1
stage=support-install
for name in install.sh install.ps1 install.html support.ps1 SHA256SUMS; do
    mv -fT -- "$prepared/$name" "$destination/$name"
done
if [ "$readme" = 1 ]; then
    [ ! -L "$destination/ПРОЧТИ-МЕНЯ.txt" ] && [ ! -d "$destination/ПРОЧТИ-МЕНЯ.txt" ] || exit 1
    mv -fT -- "$prepared/ПРОЧТИ-МЕНЯ.txt" "$destination/ПРОЧТИ-МЕНЯ.txt"
fi
[ ! -L "$destination/manifest.txt" ] && [ ! -d "$destination/manifest.txt" ] || exit 1
# COMMIT LAST: precommit errors restore supports; immutable old archives stay.
stage=manifest-commit
mv -fT -- "$prepared/manifest.txt" "$destination/manifest.txt"
REMOTE

printf 'checking public bytes (publication already committed):\n'
for file in "${FILES[@]}"; do
    curl --noproxy '*' --fail --silent --show-error --connect-timeout 10 --max-time 30 \
        "$BASE/$file" --output "$LOCAL/download"
    cmp "$LOCAL/download" "$KIT/$file" || fail "public bytes differ: $file (manifest may already be committed)"
    printf '  verified %s\n' "$file"
done
printf 'published: %s\n' "$BASE"
