#!/usr/bin/env bash
# Screenshots of every page the layout audit visits, here and at a base
# (origin/main by default), compared pixel by pixel: what a change does to
# the web UI's look, page by page, before it merges.
#
#   scripts/ui-compare.sh                    # against origin/main
#   scripts/ui-compare.sh v1.2               # against any commit
#   UI_AUDIT_ONLY=issue,pull scripts/ui-compare.sh
#
# Runs scripts/e2e.sh twice, once in a worktree of the base and once here,
# with this tree's scripts/ui-audit.mjs on both sides, so both seed the
# same data under the same names and take their screenshots the same way
# (UI_AUDIT_STABLE: the event queue settles first, and times, hashes and
# latencies, which differ between any two runs, are drawn as fixed text). Then scripts/ui-compare.mjs writes a report of
# the pages that differ to ui-compare/index.html (UI_COMPARE_OUT) and exits
# 1 if any differs by more than UI_COMPARE_THRESHOLD percent of its pixels
# (default 0.1). e2e's own needs apply (STRATADB_DIR, E2E_PORT, ...).
set -euo pipefail
ref="${1:-origin/main}"
root="$(pwd)"
out="$(realpath -m "${UI_COMPARE_OUT:-ui-compare}")"
[ -f scripts/e2e.sh ] || { echo "ui-compare: run from the repository root" >&2; exit 2; }
git rev-parse --verify --quiet "${ref}^{commit}" > /dev/null \
  || { echo "ui-compare: no such commit: ${ref}" >&2; exit 2; }

base="$(mktemp -d)"
cleanup() {
  git -C "${root}" worktree remove --force "${base}" 2>/dev/null || rm -rf "${base}"
}
trap cleanup EXIT
# Only what an earlier compare wrote there goes, never the directory.
mkdir -p "${out}"
rm -rf "${out}/base" "${out}/head" "${out}/diff" "${out}/index.html" "${out}/base.log" "${out}/head.log"

git worktree add --quiet --detach "${base}" "${ref}"
cp scripts/ui-audit.mjs "${base}/scripts/ui-audit.mjs"
# The base's own dependencies when its lock file differs from this tree's,
# else this tree's (a worktree has none of its own).
if cmp -s package-lock.json "${base}/package-lock.json"; then
  ln -s "${root}/node_modules" "${base}/node_modules"
else
  (cd "${base}" && npm ci --no-audit --no-fund --silent)
fi

export UI_AUDIT_STABLE=1
# One side's screenshots, from e2e in directory $1. e2e may fail after the
# audit took them (a fault the audit finds is still a page to compare):
# that is reported, and only a run with no screenshots stops the compare.
shoot() {
  local dir="$1" name="$2" label="$3" status=0
  echo "== screenshots of ${label}"
  (cd "${dir}" && UI_AUDIT_SHOTS="${out}/${name}" scripts/e2e.sh) > "${out}/${name}.log" 2>&1 || status=$?
  if ! compgen -G "${out}/${name}/*.png" > /dev/null; then
    tail -20 "${out}/${name}.log"
    echo "ui-compare: e2e took no screenshots of ${label} (${out}/${name}.log)" >&2
    exit 2
  fi
  [ "${status}" -eq 0 ] || echo "ui-compare: e2e failed for ${label} after its screenshots (${out}/${name}.log)"
}
shoot "${base}" base "${ref}"
shoot "${root}" head "this tree"
node scripts/ui-compare.mjs "${out}/base" "${out}/head" --out="${out}" \
  --threshold="${UI_COMPARE_THRESHOLD:-0.1}"
