#!/usr/bin/env bash
# Runs install.sh validate_manifest against a manifest under a chosen awk.
# $1 installer path, $2 manifest path; the caller controls PATH to pick the awk.
set -uo pipefail
installer=$1
manifest=$2
work=$(mktemp -d) || exit 1
trap 'rm -rf "$work"' EXIT
{
  printf '%s\n' '#!/usr/bin/env bash'
  printf '%s\n' 'die() { printf "%s" "die: $*" >&2; printf "\n" >&2; exit 1; }'
  printf '%s\n' 'note() { printf "%s" "note: $*" >&2; printf "\n" >&2; }'
  printf '%s\n' 'warn() { printf "%s" "warn: $*" >&2; printf "\n" >&2; }'
  printf '%s\n' 'PLAT=linux-x64'
  sed -n '/^validate_manifest() {/,/^}/p' "$installer"
  printf '%s\n' 'validate_manifest "$1"'
} > "$work/harness.sh"
bash "$work/harness.sh" "$manifest"
