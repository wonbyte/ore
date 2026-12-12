#!/usr/bin/env bash
# Deploys one deployment and sets its secrets in the same step.
#
# Usage: scripts/deploy.sh <name> [--ore-only | --ci-if-changed]
#   <name>           the deployment's settings file, deploy/<name>.json
#   --ore-only       deploy the ore Worker alone, leaving ore-ci as it is.
#   --ci-if-changed  deploy ore-ci only when what it would upload differs
#                    from what is deployed (scripts/ci-source.mjs). ore's
#                    own pipeline (.ore/ci.json) deploys this
#                    way: a run must not redeploy the CI Worker it runs on
#                    without a reason. Neither needs Docker: the container
#                    images are built and pushed beforehand
#                    (scripts/build-images.sh) and only referenced here.
#
# Required environment variables:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   read by Wrangler;
#                    the account id is also the one ore-ci builds clone
#                    URLs from
#   STRATADB_TOKEN   the bearer token ore sends to the catalog (stratadb's
#                    API_TOKEN for the same deployment)
#   ADMIN_TOKEN      the bearer token for the operator routes (/admin)
#   PAT_PEPPER       the HMAC key personal access tokens are hashed with.
#                    Changing it invalidates every existing token.
#   CI_SECRETS_KEY   the master key for repositories' CI secrets, set on
#                    both Workers. Changing it makes every stored secret
#                    unreadable: they must all be set again.
#
# Optional:
#   OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET
#                    a GitHub OAuth app's client id and secret, which turn
#                    on signing in with GitHub. Set both or neither.
#   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
#                    an R2 API token (Object Read & Write on ore-ci's
#                    bucket only), with which Sandbox moves ore-ci's
#                    workspace snapshots over R2's S3 API instead of the
#                    bucket binding (ci/src/sandbox.ts). Set both or
#                    neither. Leaving them out later does not remove them
#                    from a Worker that has them: `wrangler secret delete`
#                    does.
#
# The Wrangler configurations are generated from wrangler.jsonc,
# ci/wrangler.jsonc and the settings file (scripts/deploy-config.mjs) and
# deployed with `-c` and `--env <name>`.
#
# ore is deployed first, then ore-ci (ci/). A new ore-ci image rolls out
# to its containers after its deploy and stops the CI steps running in
# them, the deploy step of ore's own pipeline included: by then ore is
# already live. The one exception is a deployment without ore-ci yet,
# where ore-ci goes first because ore's CI service binding needs it.
#
# Why the secrets travel with the deploy: `wrangler deploy --secrets-file`
# uploads them together with the code, so a brand-new deployment is never
# live without its secrets, and the values in the GitHub environment are
# the single source of truth.
set -euo pipefail

name="${1:?usage: scripts/deploy.sh <name> [--ore-only | --ci-if-changed]}"
ore_only=false
ci_if_changed=false
case "${2:-}" in
  "") ;;
  --ore-only) ore_only=true ;;
  --ci-if-changed) ci_if_changed=true ;;
  *)
    echo "deploy: unknown option ${2}" >&2
    exit 2
    ;;
esac

# Both configurations, from deploy/<name>.json: a mistake in the settings
# stops the deploy here, before anything is uploaded.
node scripts/deploy-config.mjs "${name}" >/dev/null
config=".wrangler.${name}.jsonc"

# {"fingerprint", "deployed", "exists"} for ore-ci, read once.
ci_source=""
ci_exists=false
if [ "${ore_only}" = false ]; then
  source_json="$(node scripts/ci-source.mjs "${name}")"
  field() { node -e 'console.log(JSON.parse(process.argv[1])[process.argv[2]])' "${source_json}" "$1"; }
  ci_source="$(field fingerprint)"
  deployed_source="$(field deployed)"
  ci_exists="$(field exists)"
  if [ "${ci_if_changed}" = true ] && [ "${ci_source}" = "${deployed_source}" ]; then
    echo "deploy: ore-ci is unchanged (${ci_source}), leaving it as it is"
    ore_only=true
  elif [ "${ci_if_changed}" = true ]; then
    echo "deploy: ore-ci changed (${deployed_source:-unknown} -> ${ci_source})"
  fi
fi

required=(STRATADB_TOKEN ADMIN_TOKEN PAT_PEPPER CI_SECRETS_KEY)
if [ "${ore_only}" = false ]; then
  required+=(CLOUDFLARE_ACCOUNT_ID)
fi
for secret in "${required[@]}"; do
  if [ -z "${!secret:-}" ]; then
    echo "deploy: the ${secret} secret is not set for the '${name}' deploy" >&2
    exit 2
  fi
done
if [ "${ADMIN_TOKEN}" = "${STRATADB_TOKEN}" ] || [ "${ADMIN_TOKEN}" = "${PAT_PEPPER}" ] || [ "${STRATADB_TOKEN}" = "${PAT_PEPPER}" ]; then
  echo "deploy: STRATADB_TOKEN, ADMIN_TOKEN and PAT_PEPPER must be different values" >&2
  exit 2
fi
if [ "${CI_SECRETS_KEY}" = "${PAT_PEPPER}" ] || [ "${CI_SECRETS_KEY}" = "${ADMIN_TOKEN}" ] || [ "${CI_SECRETS_KEY}" = "${STRATADB_TOKEN}" ]; then
  echo "deploy: CI_SECRETS_KEY must differ from the other secrets" >&2
  exit 2
fi
if [ "${#CI_SECRETS_KEY}" -lt 32 ]; then
  echo "deploy: CI_SECRETS_KEY must be at least 32 characters" >&2
  exit 2
fi
if { [ -n "${OAUTH_CLIENT_ID:-}" ] && [ -z "${OAUTH_CLIENT_SECRET:-}" ]; } || { [ -z "${OAUTH_CLIENT_ID:-}" ] && [ -n "${OAUTH_CLIENT_SECRET:-}" ]; }; then
  echo "deploy: set both OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET, or neither" >&2
  exit 2
fi
if { [ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -z "${R2_SECRET_ACCESS_KEY:-}" ]; } || { [ -z "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ]; }; then
  echo "deploy: set both R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, or neither" >&2
  exit 2
fi
if [ "${#PAT_PEPPER}" -lt 32 ]; then
  echo "deploy: PAT_PEPPER must be at least 32 characters" >&2
  exit 2
fi

# The file is created readable only by this user and removed on exit, even
# when the deploy fails. Node writes it so the value never appears in a
# command line or in the job log.
secrets_file="$(mktemp)"
ci_secrets_file="$(mktemp)"
trap 'rm -f "${secrets_file}" "${ci_secrets_file}"' EXIT
chmod 600 "${secrets_file}" "${ci_secrets_file}"
SECRETS_FILE="${secrets_file}" CI_SECRETS_FILE="${ci_secrets_file}" node -e '
  const { writeFileSync } = require("node:fs");
  const env = process.env;
  writeFileSync(
    env.SECRETS_FILE,
    JSON.stringify({
      STRATADB_TOKEN: env.STRATADB_TOKEN,
      ADMIN_TOKEN: env.ADMIN_TOKEN,
      PAT_PEPPER: env.PAT_PEPPER,
      CI_SECRETS_KEY: env.CI_SECRETS_KEY,
      // Absent values are left out of the file.
      OAUTH_CLIENT_ID: env.OAUTH_CLIENT_ID || undefined,
      OAUTH_CLIENT_SECRET: env.OAUTH_CLIENT_SECRET || undefined,
    })
  );
  writeFileSync(
    env.CI_SECRETS_FILE,
    JSON.stringify({
      CI_SECRETS_KEY: env.CI_SECRETS_KEY,
      R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID || undefined,
      R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY || undefined,
    })
  );
'

# ore-ci builds its clone URLs from the account id, which is passed as a
# var here rather than written into the settings file. CI_SOURCE records
# what was deployed, for the next --ci-if-changed.
deploy_ci() {
  (
    cd ci
    npx wrangler deploy -c "${config}" --env "${name}" --secrets-file "${ci_secrets_file}" \
      --var "CLOUDFLARE_ACCOUNT_ID:${CLOUDFLARE_ACCOUNT_ID}" \
      --var "CI_SOURCE:${ci_source}"
  )
}

deploy_ore() {
  # The web UI's browser bundle ships as static assets with the Worker,
  # named by a hash of its bytes so browsers keep it until it changes
  # (src/ui/assets.ts).
  npm run --silent build:ui
  local asset_version
  asset_version="$(cat public/ui/client.js public/ui/style.css | sha256sum | cut -c1-16)"
  # Always `wrangler deploy`: the configuration declares the Durable Object
  # class in `exports`, which `wrangler versions upload` and gradual
  # rollouts reject.
  npx wrangler deploy -c "${config}" --env "${name}" --secrets-file "${secrets_file}" \
    --define "ASSET_VERSION:'${asset_version}'"
}

if [ "${ore_only}" = true ]; then
  echo "deploy: leaving ore-ci as it is"
  deploy_ore
elif [ "${ci_exists}" = true ]; then
  echo "deploy: ore first, then ore-ci"
  deploy_ore
  deploy_ci
else
  echo "deploy: ore-ci is not deployed yet: ore-ci first, then ore"
  deploy_ci
  deploy_ore
fi
