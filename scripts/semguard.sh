#!/bin/sh
# Runs semguard, ore's security rules (semguard.toml, .semguard/rules), the
# way `npm run check` and CI do: `scripts/semguard.sh check` checks the
# project and then that the rules still catch .semguard/fixture's
# examples; any other arguments go to semguard as they are.
#
# semguard comes from its GitHub release (one ~17 MB binary for this
# platform, not the npm package's ~600 MB of every platform's), pinned to
# VERSION and to the SHA-256 of each archive below, and is kept in
# node_modules/.cache/semguard. A semguard already on PATH at VERSION is
# used instead.

set -eu

VERSION=0.8.0
TAG=v0.8

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64)
    target=x86_64-unknown-linux-musl
    sha=6767ea85fa9f48759029c7905f77a1cff9ac4d7bb482cd35b6e538631a7fca15 ;;
  Linux/aarch64 | Linux/arm64)
    target=aarch64-unknown-linux-musl
    sha=9ebc3874ebe8a658a9ab9bea1c306ee28a204e84416726c51e4f1320927aff4f ;;
  Darwin/arm64)
    target=aarch64-apple-darwin
    sha=3170bb2cc4a25c52359beb16c2bd6d91b12fbb5700db9a6695e463e803bf1e37 ;;
  Darwin/x86_64)
    target=x86_64-apple-darwin
    sha=fd0bce7baed86ac114cfe3a0a0c85aa8768c3826d0f7218c576f57e5bbdc7a90 ;;
  *)
    echo "semguard.sh: no semguard release for $(uname -s) on $(uname -m)" >&2
    exit 1 ;;
esac

cd "$(dirname "$0")/.."

if command -v semguard >/dev/null 2>&1 &&
  [ "$(semguard --version)" = "semguard $VERSION" ]; then
  bin=semguard
else
  dir="node_modules/.cache/semguard/$VERSION"
  bin="$dir/semguard"
  if [ ! -x "$bin" ]; then
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT INT TERM
    archive="semguard-$target.tar.gz"
    curl --fail --silent --show-error --location --retry 3 \
      --output "$work/$archive" \
      "https://github.com/leostera/semguard/releases/download/$TAG/$archive"
    if command -v sha256sum >/dev/null 2>&1; then
      actual="$(sha256sum "$work/$archive" | cut -d ' ' -f 1)"
    else
      actual="$(shasum -a 256 "$work/$archive" | cut -d ' ' -f 1)"
    fi
    if [ "$actual" != "$sha" ]; then
      echo "semguard.sh: $archive's SHA-256 is $actual, expected $sha" >&2
      exit 1
    fi
    tar -xzf "$work/$archive" -C "$work"
    mkdir -p "$dir"
    install -m 0755 "$work/semguard-$target/semguard" "$bin"
    # Removed now: the exec below would skip the trap.
    rm -rf "$work"
    trap - EXIT INT TERM
  fi
fi

if [ "${1:-}" = check ] && [ "$#" -eq 1 ]; then
  "$bin" check --no-server
  SEMGUARD="$bin" node scripts/semguard-fixture.mjs
else
  exec "$bin" "$@"
fi
