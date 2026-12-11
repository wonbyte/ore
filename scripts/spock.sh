#!/bin/sh
# Runs spock over ore's specs (specs/*.spock), the way `npm run check` and
# CI do: `scripts/spock.sh` checks every model against what it expects
# (`spock check --quiet specs`), the models of bugs included; any
# arguments go to spock as they are (`scripts/spock.sh check
# specs/codeindex.spock --model fixed`). The binary comes from
# scripts/tool.sh (a pinned release).

set -eu

cd "$(dirname "$0")/.."
bin="$(scripts/tool.sh spock)"

if [ "$#" -eq 0 ]; then
  exec "$bin" check --quiet specs
else
  exec "$bin" "$@"
fi
