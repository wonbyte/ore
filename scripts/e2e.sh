#!/usr/bin/env bash
# End-to-end: a real git client against ore running under `wrangler dev`,
# with the stratadb Worker running beside it as the catalog and the
# Artifacts local simulator holding the objects.
#
#   scripts/e2e.sh                 # clones stratadb at STRATADB_REF into a temp dir
#   STRATADB_DIR=../stratadb scripts/e2e.sh
#
# Needs git 2.32+ (the Artifacts simulator), Node 26 and a free port
# (E2E_PORT, default 8797). Nothing touches a deployed Worker.
set -euo pipefail

port="${E2E_PORT:-8797}"
# The stratadb commit the catalog runs at. Pinned so the gate is
# reproducible and never runs unreviewed code on the runners that also
# deploy; bump it deliberately when stratadb changes.
stratadb_ref="${STRATADB_REF:-c3b40e3732813d1eefc86bebbd9e16128d4017b6}"
base="http://127.0.0.1:${port}"
# The SSH gateway's port, when Go and OpenSSH are present (see below).
ssh_port="${E2E_SSH_PORT:-2297}"
root="$(pwd)"
# The gateway's shared secret, local-only. It is passed as a var: wrangler
# loads from .dev.vars only the secrets wrangler.jsonc declares, and the
# gateway's are optional.
ssh_secret="e2e-ssh-gateway-secret-0123456789abcdef"
work="$(mktemp -d)"
trap 'cleanup' EXIT

dev_pid=""
gateway_pid=""
cleanup() {
  if [ -n "${gateway_pid}" ]; then
    kill "${gateway_pid}" 2>/dev/null || true
    wait "${gateway_pid}" 2>/dev/null || true
  fi
  # wrangler dev spawns workerd children; the whole process group goes,
  # or the next run finds the port taken by a server from this one.
  if [ -n "${dev_pid}" ]; then
    kill -- "-${dev_pid}" 2>/dev/null || kill "${dev_pid}" 2>/dev/null || true
    wait "${dev_pid}" 2>/dev/null || true
  fi
  rm -rf "${work}"
}

# Every probe is bounded: a half-dead server must fail the run, not hang it.
probe() { curl -sf --max-time 5 "$@"; }

say() { printf '\n== %s\n' "$*"; }
# Matches a fixed string inside a variable. Used instead of
# `printf ... | grep -q`: with pipefail, grep -q exiting early kills printf
# with SIGPIPE and a large match reads as a failure.
contains() { grep -qF -- "$2" <<<"$1"; }
fail() { echo "e2e: $*" >&2; exit 1; }

# -- the catalog Worker -----------------------------------------------------
if [ -n "${STRATADB_DIR:-}" ]; then
  stratadb_dir="$(cd "${STRATADB_DIR}" && pwd)"
else
  say "fetching stratadb at ${stratadb_ref}"
  stratadb_dir="${work}/stratadb"
  git init --quiet "${stratadb_dir}"
  git -C "${stratadb_dir}" fetch --quiet --depth 1 https://github.com/wonbyte/stratadb "${stratadb_ref}"
  git -C "${stratadb_dir}" checkout --quiet FETCH_HEAD
  # stratadb's lock file lags its package.json on main, so `npm ci` refuses
  # it; a plain install resolves the same versions. No package's install
  # scripts run: this workspace is what CI's later steps (deploy, with its
  # secrets) restore, and wrangler and workerd need none to start.
  (cd "${stratadb_dir}" && npm install --ignore-scripts --no-audit --no-fund --silent)
fi
[ -f "${stratadb_dir}/wrangler.jsonc" ] || fail "no wrangler.jsonc in ${stratadb_dir}"

# Both Workers read their secrets from .dev.vars next to their config.
# The values are local-only and must match: ore's STRATADB_TOKEN is the
# API_TOKEN stratadb checks.
printf 'API_TOKEN=e2e-stratadb-token\nADMIN_TOKEN=e2e-stratadb-admin\n' > "${stratadb_dir}/.dev.vars"
ore_vars="${work}/ore.dev.vars"
printf 'STRATADB_TOKEN=e2e-stratadb-token\nADMIN_TOKEN=e2e-ore-admin\nPAT_PEPPER=e2e-pepper-0123456789abcdef0123456789\nCI_SECRETS_KEY=e2e-ci-secrets-key-0123456789abcdef\n' > "${ore_vars}"

# -- start both Workers in one dev session ----------------------------------
say "starting wrangler dev on port ${port}"
# wrangler reads .dev.vars from each config's directory; ore's is written
# to a temporary copy of the project so the checkout stays clean.
ore_dir="${work}/ore"
mkdir -p "${ore_dir}"
npm run --silent build:ui:cached
cp -r "$(pwd)/src" "$(pwd)/public" "$(pwd)/wrangler.jsonc" "$(pwd)/package.json" "$(pwd)/worker-configuration.d.ts" "${ore_dir}/"
ln -s "$(pwd)/node_modules" "${ore_dir}/node_modules"
cp "${ore_vars}" "${ore_dir}/.dev.vars"
if probe "${base}/health" > /dev/null 2>&1 || curl -s --max-time 2 "${base}/" > /dev/null 2>&1; then
  fail "port ${port} is already in use; set E2E_PORT or stop the other server"
fi
setsid bash -c "cd '${ore_dir}' && exec npx wrangler dev -c wrangler.jsonc -c '${stratadb_dir}/wrangler.jsonc' \
    --port '${port}' --ip 127.0.0.1 --var SSH_GATEWAY:on --var "SSH_GATEWAY_SECRET:${ssh_secret}" --show-interactive-dev-session=false --log-level=warn" \
  > "${work}/dev.log" 2>&1 &
dev_pid=$!

for _ in $(seq 1 120); do
  if probe "${base}/health" > /dev/null 2>&1; then break; fi
  kill -0 "${dev_pid}" 2>/dev/null || { cat "${work}/dev.log"; fail "wrangler dev exited"; }
  sleep 1
done
probe "${base}/health" > /dev/null || { cat "${work}/dev.log"; fail "ore did not come up on ${base}"; }

# -- bootstrap a user and a repository ---------------------------------------
say "creating a user and a repository"
login="e2e$(date +%s)"
created="$(probe -X POST "${base}/admin/users" -H 'Authorization: Bearer e2e-ore-admin' \
  -H 'content-type: application/json' -d "{\"login\":\"${login}\"}")"
token="$(printf '%s' "${created}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token))')"
[ -n "${token}" ] || fail "no token in ${created}"

repo_json="$(probe -X POST "${base}/api/repos" -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' -d '{"name":"hello","visibility":"private"}')"
clone_url="$(printf '%s' "${repo_json}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).cloneUrl))')"
# cloneUrl carries PUBLIC_URL (localhost:8787); the dev server is on $port.
clone_url="${base}/${login}/hello.git"
auth_header="Authorization: Basic $(printf 'x:%s' "${token}" | base64 | tr -d '\n')"
git_auth=(-c "http.extraHeader=${auth_header}")

# -- clone (empty), commit, push --------------------------------------------
say "cloning the empty repository"
git "${git_auth[@]}" clone --quiet "${clone_url}" "${work}/a" 2>&1 | grep -v 'empty repository' || true
cd "${work}/a"
git config user.email e2e@example.com
git config user.name "e2e"
git checkout --quiet -b main
printf 'hello from ore\n' > README.md
git add README.md
git commit --quiet -m "first"
say "pushing main"
git "${git_auth[@]}" push --quiet origin main

# -- a second clone sees the commit ------------------------------------------
say "cloning again"
git "${git_auth[@]}" clone --quiet "${clone_url}" "${work}/b"
grep -q 'hello from ore' "${work}/b/README.md" || fail "second clone does not contain the pushed file"
[ "$(git -C "${work}/b" rev-parse HEAD)" = "$(git rev-parse HEAD)" ] || fail "second clone is at a different commit"

# -- fetch over protocol v2 explicitly ---------------------------------------
say "fetching with protocol v2"
printf 'second\n' >> README.md && git commit --quiet -am "second"
git "${git_auth[@]}" push --quiet origin main
git -C "${work}/b" "${git_auth[@]}" -c protocol.version=2 pull --quiet
[ "$(git -C "${work}/b" rev-parse HEAD)" = "$(git rev-parse HEAD)" ] || fail "v2 pull did not fetch the second commit"

# -- anonymous access is refused, a wrong token too --------------------------
say "checking refusals"
if git clone --quiet "${clone_url}" "${work}/anon" 2>/dev/null; then fail "anonymous clone of a private repository succeeded"; fi
if git -c "http.extraHeader=Authorization: Basic $(printf 'x:ore_bad' | base64)" clone --quiet "${clone_url}" "${work}/bad" 2>/dev/null; then fail "clone with a bad token succeeded"; fi

# -- branch protection -------------------------------------------------------
say "protecting main and pushing with a write-scoped token"
probe -X PUT "${base}/api/repos/${login}/hello/branch-rules" -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' -d '{"rules":[{"pattern":"main","requiredRole":"admin"}]}' > /dev/null
write_token="$(probe -X POST "${base}/api/user/tokens" -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' -d '{"label":"write","scope":"write"}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token))')"
write_auth=(-c "http.extraHeader=Authorization: Basic $(printf 'x:%s' "${write_token}" | base64 | tr -d '\n')")
printf 'third\n' >> README.md && git commit --quiet -am "third"
if output="$(git "${write_auth[@]}" push origin main 2>&1)"; then
  fail "push to a protected branch with a write token succeeded"
fi
contains "${output}" 'requires admin access' || { printf '%s\n' "${output}"; fail "rejection reason not shown to the client"; }
git "${write_auth[@]}" push --quiet origin main:topic
git "${git_auth[@]}" push --quiet origin main

# -- the catalog saw every accepted push ------------------------------------
say "checking the push history"
# Push events reach the history through the queue consumer, which the dev
# server runs with the configured batch timeout (5 s), so poll briefly.
pushes=""
for _ in $(seq 1 30); do
  pushes="$(probe "${base}/api/repos/${login}/hello/pushes" -H "Authorization: Bearer ${token}")"
  if contains "${pushes}" 'refs/heads/topic'; then break; fi
  sleep 1
done
contains "${pushes}" 'refs/heads/topic' || { echo "${pushes}"; fail "push history is missing refs/heads/topic"; }
commits="$(probe "${base}/api/repos/${login}/hello/commits?limit=5" -H "Authorization: Bearer ${token}")"
contains "${commits}" '"third"' || { echo "${commits}"; fail "commit log is missing the third commit"; }

# -- a push larger than git's default http.postBuffer (1 MiB) ----------------
# git first sends a probe ("0000"), then the real body with chunked
# encoding. Both must work with no client configuration.
say "pushing a 3 MiB file with the default postBuffer"
head -c 3145728 /dev/urandom > big.bin
git add big.bin && git commit --quiet -m "big"
git "${git_auth[@]}" -c http.postBuffer=1048576 push --quiet origin main
git -C "${work}/b" "${git_auth[@]}" pull --quiet
cmp -s big.bin "${work}/b/big.bin" || fail "the large file did not round-trip"

# -- many refs in one push ----------------------------------------------------
say "pushing 150 tags at once"
for i in $(seq 1 150); do git tag "v0.0.${i}"; done
git "${git_auth[@]}" push --quiet origin --tags
tag_count="$(git -C "${work}/b" "${git_auth[@]}" ls-remote --tags origin | wc -l | tr -d ' ')"
[ "${tag_count}" = "150" ] || fail "expected 150 tags upstream, found ${tag_count}"
# Every tag becomes an event; the history keeps the newest 50.
history=""
for _ in $(seq 1 60); do
  history="$(probe "${base}/api/repos/${login}/hello/pushes" -H "Authorization: Bearer ${token}")"
  if [ "$(printf '%s' "${history}" | grep -o 'refs/tags/' | wc -l | tr -d ' ')" -ge 50 ]; then break; fi
  sleep 1
done
[ "$(printf '%s' "${history}" | grep -o 'refs/tags/' | wc -l | tr -d ' ')" -ge 50 ] || { echo "${history}"; fail "tag push events did not reach the history"; }

# -- a rejection too large for one side-band packet --------------------------
say "rejecting a push of 900 branches plus a forbidden ref"
for i in $(seq 1 900); do printf 'create refs/heads/bulk/branch-with-a-fairly-long-name-%s HEAD\n' "${i}"; done > "${work}/bulk.txt"
git update-ref --stdin < "${work}/bulk.txt"
git update-ref refs/remotes/origin/forbidden HEAD
if output="$(git "${git_auth[@]}" push origin 'refs/heads/bulk/*:refs/heads/bulk/*' refs/remotes/origin/forbidden:refs/remotes/origin/forbidden 2>&1)"; then
  fail "a push including refs/remotes succeeded"
fi
contains "$(grep -F 'origin/forbidden' <<<"${output}")" 'only refs/heads' || { printf '%s\n' "${output}" | grep -v 'bulk/branch' | tail -8; fail "large rejection was not reported per ref"; }
if contains "${output}" 'HTTP 500'; then fail "large rejection produced HTTP 500"; fi

# -- delete and re-create keeps nothing of the old repository ----------------
say "deleting and re-creating with a collaborator on the old one"
friend_login="friend$(date +%s)"
friend_token="$(probe -X POST "${base}/admin/users" -H 'Authorization: Bearer e2e-ore-admin' -H 'content-type: application/json' \
  -d "{\"login\":\"${friend_login}\"}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token))')"
probe -X PUT "${base}/api/repos/${login}/hello/collaborators/${friend_login}" -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' -d '{"role":"admin"}' > /dev/null
probe -X DELETE "${base}/api/repos/${login}/hello" -H "Authorization: Bearer ${token}" > /dev/null
probe -X POST "${base}/api/repos" -H "Authorization: Bearer ${token}" -H 'content-type: application/json' \
  -d '{"name":"hello","visibility":"private"}' > /dev/null
friend_status="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "${base}/api/repos/${login}/hello" -H "Authorization: Bearer ${friend_token}")"
[ "${friend_status}" = "404" ] || fail "a collaborator of the deleted repository can still see the new one (HTTP ${friend_status})"
if git -c "http.extraHeader=Authorization: Basic $(printf 'x:%s' "${friend_token}" | base64 | tr -d '\n')" clone --quiet "${clone_url}" "${work}/friend" 2>/dev/null; then
  fail "a collaborator of the deleted repository can clone the new one"
fi
fresh="$(git "${git_auth[@]}" ls-remote "${clone_url}" | wc -l | tr -d ' ')"
[ "${fresh}" = "0" ] || fail "the re-created repository is not empty (${fresh} refs)"

# -- importing a public repository --------------------------------------------
say "importing a public repository from GitHub"
import_json="$(probe -X POST "${base}/api/repos/import" -H "Authorization: Bearer ${token}" -H 'content-type: application/json' \
  -d '{"name":"imported","visibility":"private","source":{"url":"https://github.com/wonbyte/ore","branch":"main","depth":1}}')" || fail "import request failed"
for _ in $(seq 1 60); do
  state="$(probe "${base}/api/repos/${login}/imported" -H "Authorization: Bearer ${token}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).state))')"
  [ "${state}" = "active" ] && break
  [ "${state}" = "import_failed" ] && fail "import failed: ${import_json}"
  sleep 1
done
[ "${state}" = "active" ] || fail "import did not become active"
git "${git_auth[@]}" clone --quiet "${base}/${login}/imported.git" "${work}/imported"
[ -f "${work}/imported/README.md" ] || fail "imported clone has no README"
grep -q '^# ore' "${work}/imported/README.md" || fail "imported README is not ore's"

# -- force pushes -------------------------------------------------------------
say "force-pushing a protected branch with real git"
# "hello" was deleted and re-created above, so push main into it first.
git "${git_auth[@]}" push --quiet origin main
git "${git_auth[@]}" push --quiet origin v0.0.1
probe -X PUT "${base}/api/repos/${login}/hello/branch-rules" -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' -d '{"rules":[{"pattern":"main"}],"tagRules":[{"pattern":"*"}]}' > /dev/null
before="$(git rev-parse HEAD)"
[ "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/main | cut -f1)" = "${before}" ] || fail "main not pushed before the force test"
git commit --quiet --amend -m "rewritten"
if output="$(git "${git_auth[@]}" push --force origin main 2>&1)"; then
  fail "force push to a protected branch succeeded"
fi
contains "${output}" 'force push to protected branch (main) refused' || { printf '%s\n' "${output}" | tail -5; fail "force push was not refused with the reason"; }
remote_main="$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/main | cut -f1)"
[ "${remote_main}" = "${before}" ] || fail "protected branch was not restored (${remote_main} != ${before})"
# The branch is intact for everyone: a fresh clone sees the old tip.
git "${git_auth[@]}" clone --quiet "${clone_url}" "${work}/after-force"
[ "$(git -C "${work}/after-force" rev-parse HEAD)" = "${before}" ] || fail "fresh clone does not see the restored tip"
# A moved protected tag is refused before forwarding.
git tag -f v0.0.1 HEAD
if git "${git_auth[@]}" push --force origin refs/tags/v0.0.1 2>/dev/null; then fail "moving a protected tag succeeded"; fi
# Force push stays possible where no rule applies.
git "${git_auth[@]}" push --quiet --force origin HEAD:refs/heads/scratch
git "${git_auth[@]}" push --quiet --force origin HEAD~0:refs/heads/scratch
git reset --quiet --hard "${before}"

# -- a partial push: one ref refused, the other applied ----------------------
say "pushing two refs where one is refused"
probe -X PUT "${base}/api/repos/${login}/hello/branch-rules" -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' -d '{"rules":[{"pattern":"main","requiredRole":"admin"}]}' > /dev/null
printf 'partial\n' >> README.md && git commit --quiet -am "partial"
if output="$(git "${write_auth[@]}" push origin HEAD:refs/heads/main HEAD:refs/heads/partial 2>&1)"; then
  fail "push with a refused ref reported success"
fi
contains "${output}" 'requires admin access' || { printf '%s\n' "${output}" | tail -6; fail "refused ref not reported"; }
contains "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/partial)" "$(git rev-parse HEAD)" || fail "the allowed ref of a partial push was not applied"
[ "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/main | cut -f1)" = "${before}" ] || fail "the refused ref of a partial push moved"
git reset --quiet --hard "${before}"

# -- the refs API against the same repository --------------------------------
say "creating and deleting a branch through the API"
head_oid="$(git rev-parse HEAD)"
created="$(probe -X PUT "${base}/api/repos/${login}/hello/branches/api/made" -H "Authorization: Bearer ${write_token}" \
  -H 'content-type: application/json' -d "{\"target\":\"${head_oid}\"}")"
contains "${created}" "\"oid\":\"${head_oid}\"" || { printf '%s\n' "${created}"; fail "branch not created through the API"; }
contains "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/api/made)" "${head_oid}" || fail "git does not see the API-made branch"
branches="$(probe "${base}/api/repos/${login}/hello/branches" -H "Authorization: Bearer ${token}")"
contains "${branches}" '"name":"api/made"' || fail "branch list misses the API-made branch"
contains "${branches}" '"name":"main","oid":"' || fail "branch list misses main"
tags="$(probe "${base}/api/repos/${login}/hello/tags" -H "Authorization: Bearer ${token}")"
contains "${tags}" '"name":"v0.0.1"' || fail "tag list misses v0.0.1"
refused="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' -X DELETE "${base}/api/repos/${login}/hello/branches/main" -H "Authorization: Bearer ${token}")"
[ "${refused}" = "403" ] || fail "deleting the default branch answered ${refused}, not 403"
deleted="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' -X DELETE "${base}/api/repos/${login}/hello/branches/api/made" -H "Authorization: Bearer ${write_token}")"
[ "${deleted}" = "204" ] || fail "deleting the API-made branch answered ${deleted}"
[ -z "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/api/made)" ] || fail "API-deleted branch still exists"

# -- Git LFS with the real client --------------------------------------------
if git lfs version > /dev/null 2>&1; then
  say "pushing and cloning a Git LFS object"
  git checkout --quiet -b lfs
  git lfs install --local > /dev/null
  git lfs track asset.bin > /dev/null
  head -c 2097152 /dev/urandom > asset.bin
  lfs_sum="$(sha256sum asset.bin | cut -d' ' -f1)"
  git add .gitattributes asset.bin
  git commit --quiet -m "an LFS object"
  # git-lfs notes that the remote has no locking API; only a failed push
  # matters.
  lfs_push="$(git "${git_auth[@]}" push --quiet origin lfs 2>&1)" || { printf '%s\n' "${lfs_push}"; fail "the LFS push failed"; }
  # The clone fetches pointers; the object comes with `git lfs pull`, so
  # this needs no global git-lfs install on the machine.
  git "${git_auth[@]}" clone --quiet -b lfs "${clone_url}" "${work}/lfs"
  git -C "${work}/lfs" lfs install --local > /dev/null
  git -C "${work}/lfs" "${git_auth[@]}" lfs pull
  [ "$(sha256sum "${work}/lfs/asset.bin" | cut -d' ' -f1)" = "${lfs_sum}" ] || fail "the cloned LFS object differs from the pushed one"
  git checkout --quiet main
else
  say "skipping Git LFS: git-lfs is not installed"
fi

# -- git over SSH through the gateway -----------------------------------------
# ore's SSH server (ssh/) runs here as a plain process, as it would in its
# container, signing its requests to the dev server with the shared secret.
if command -v go > /dev/null 2>&1 && command -v ssh > /dev/null 2>&1 && command -v ssh-keygen > /dev/null 2>&1; then
  say "cloning and pushing over SSH through the gateway"
  (cd "${root}/ssh" && go build -o "${work}/ore-ssh" .)
  ssh-keygen -q -t ed25519 -N '' -C e2e -f "${work}/host_key"
  ssh-keygen -q -t ed25519 -N '' -C e2e -f "${work}/id_ssh"
  ssh-keygen -q -t ed25519 -N '' -C e2e -f "${work}/id_other"
  probe -X POST "${base}/api/user/keys" -H "Authorization: Bearer ${token}" -H 'content-type: application/json' \
    -d "{\"key\":\"$(cat "${work}/id_ssh.pub")\",\"title\":\"e2e\"}" > /dev/null || fail "adding the SSH key failed"
  ORE_URL="${base}" SSH_GATEWAY_SECRET="${ssh_secret}" \
    SSH_HOST_KEY="$(cat "${work}/host_key")" LISTEN="127.0.0.1:${ssh_port}" \
    "${work}/ore-ssh" > "${work}/ssh.log" 2>&1 &
  gateway_pid=$!
  ssh_opts="-o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -p ${ssh_port}"
  for _ in $(seq 1 50); do
    if (exec 3<>"/dev/tcp/127.0.0.1/${ssh_port}") 2>/dev/null; then break; fi
    kill -0 "${gateway_pid}" 2>/dev/null || { cat "${work}/ssh.log"; fail "the SSH gateway exited"; }
    sleep 0.2
  done
  ssh_url="ssh://git@127.0.0.1:${ssh_port}/${login}/hello.git"
  export GIT_SSH_COMMAND="ssh -i ${work}/id_ssh ${ssh_opts}"
  git clone --quiet "${ssh_url}" "${work}/ssh-clone" || { cat "${work}/ssh.log"; fail "clone over SSH failed"; }
  [ "$(git -C "${work}/ssh-clone" rev-parse HEAD)" = "$(git rev-parse main)" ] || fail "the SSH clone is at a different commit"
  # A key acts with write scope: main (admin only) is refused with the
  # reason, a new branch is accepted, and deleting it sends no pack.
  cd "${work}/ssh-clone"
  git config user.email e2e@example.com && git config user.name e2e
  printf 'over ssh\n' >> README.md && git commit --quiet -am "over ssh"
  if output="$(git push origin main 2>&1)"; then fail "a push to admin-only main over SSH succeeded"; fi
  contains "${output}" 'requires admin access' || { printf '%s\n' "${output}"; fail "the SSH push refusal was not shown"; }
  git push --quiet origin HEAD:refs/heads/via-ssh || fail "push over SSH failed"
  contains "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/via-ssh)" "$(git rev-parse HEAD)" || fail "the SSH push did not land"
  git push --quiet origin :refs/heads/via-ssh || fail "deleting a branch over SSH failed"
  [ -z "$(git "${git_auth[@]}" ls-remote "${clone_url}" refs/heads/via-ssh)" ] || fail "the branch deleted over SSH still exists"
  git pull --quiet || fail "pull over SSH failed"
  cd "${work}/a"
  # The shell greets and exits; an unknown key is refused.
  greeting="$(ssh -i "${work}/id_ssh" ${ssh_opts} git@127.0.0.1 2>&1 < /dev/null || true)"
  contains "${greeting}" "Hi ${login}!" || { printf '%s\n' "${greeting}"; fail "the SSH greeting does not name the user"; }
  if GIT_SSH_COMMAND="ssh -i ${work}/id_other ${ssh_opts}" git ls-remote "${ssh_url}" > /dev/null 2>&1; then
    fail "an unknown SSH key was accepted"
  fi
  unset GIT_SSH_COMMAND
  kill "${gateway_pid}" 2>/dev/null || true
  wait "${gateway_pid}" 2>/dev/null || true
  gateway_pid=""
else
  say "skipping the SSH gateway: needs go and OpenSSH"
fi

# -- the web UI, signed in through the form ----------------------------------
say "signing in to the web UI and rendering the repository"
jar="${work}/cookies"
status="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' -c "${jar}" -X POST "${base}/login" \
  -H "Origin: ${base}" --data-urlencode "token=${token}" --data-urlencode "next=/${login}/hello")"
[ "${status}" = "303" ] || fail "signing in answered ${status}, not 303"
page="$(probe -b "${jar}" "${base}/${login}/hello")"
contains "${page}" 'README.md' || fail "the repository page does not list README.md"
contains "${page}" 'hello from ore' || fail "the repository page does not show the README"
contains "$(probe "${base}/${login}/hello")" 'Sign in to see this path.' || fail "a signed-out viewer saw the private repository"
probe -o /dev/null "${base}/ui/client.js" || fail "the browser bundle is not served"

# -- the web UI's layout in a real browser -----------------------------------
# Every page at desktop and phone widths and in dark mode (scripts/ui-audit.mjs
# seeds its own users and repository). Needs the playwright package (a
# devDependency) and its Chromium. ore-ci's runner image (ci/Dockerfile)
# carries that Chromium in /opt/pw-browsers with a marker naming its
# playwright version: there a check that cannot run fails e2e. Elsewhere,
# without a browser, it is skipped.
image_playwright=""
if [ -f /opt/pw-browsers/ore-ci-playwright ]; then
  image_playwright="$(cat /opt/pw-browsers/ore-ci-playwright)"
  export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-/opt/pw-browsers}"
fi
if (cd "${root}" && node -e 'require.resolve("playwright")') > /dev/null 2>&1; then
  say "checking the web UI's layout in a browser"
  audit=0
  (cd "${root}" && UI_AUDIT_URL="${base}" UI_AUDIT_ADMIN_TOKEN=e2e-ore-admin node scripts/ui-audit.mjs) || audit=$?
  case "${audit}" in
    0) ;;
    2)
      [ -z "${image_playwright}" ] \
        || fail "the layout check could not run in the runner image, whose Chromium is playwright ${image_playwright}'s; ci/Dockerfile's PLAYWRIGHT_VERSION must be package.json's playwright"
      say "skipping the layout check: it could not run (see above)"
      ;;
    *) fail "the web UI layout check found faults" ;;
  esac
elif [ -n "${image_playwright}" ]; then
  fail "the runner image carries Chromium but the playwright package is not installed"
else
  say "skipping the layout check: the playwright package is not installed"
fi

say "e2e passed"
