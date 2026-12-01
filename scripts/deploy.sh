#!/usr/bin/env bash
# Deploys one environment and sets its secrets in the same step.
#
# Usage: scripts/deploy.sh <environment>   (an entry under "env" in wrangler.jsonc)
#
# Required environment variables:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   read by Wrangler
#   STRATADB_TOKEN   the bearer token ore sends to the catalog (stratadb's
#                    API_TOKEN for the same environment)
#   ADMIN_TOKEN      the bearer token for the operator routes (/admin)
#   PAT_PEPPER       the HMAC key personal access tokens are hashed with.
#                    Changing it invalidates every existing token.
#
# Why the secrets travel with the deploy: `wrangler deploy --secrets-file`
# uploads them together with the code, so a brand-new environment is never
# live without its secrets, and the values in the GitHub environment are
# the single source of truth.
set -euo pipefail

environment="${1:?usage: scripts/deploy.sh <environment>}"

for secret in STRATADB_TOKEN ADMIN_TOKEN PAT_PEPPER; do
  if [ -z "${!secret:-}" ]; then
    echo "deploy: the ${secret} secret is not set for the '${environment}' GitHub environment" >&2
    exit 2
  fi
done
if [ "${ADMIN_TOKEN}" = "${STRATADB_TOKEN}" ] || [ "${ADMIN_TOKEN}" = "${PAT_PEPPER}" ] || [ "${STRATADB_TOKEN}" = "${PAT_PEPPER}" ]; then
  echo "deploy: STRATADB_TOKEN, ADMIN_TOKEN and PAT_PEPPER must be different values" >&2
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
trap 'rm -f "${secrets_file}"' EXIT
chmod 600 "${secrets_file}"
SECRETS_FILE="${secrets_file}" node -e '
  const { writeFileSync } = require("node:fs");
  writeFileSync(
    process.env.SECRETS_FILE,
    JSON.stringify({
      STRATADB_TOKEN: process.env.STRATADB_TOKEN,
      ADMIN_TOKEN: process.env.ADMIN_TOKEN,
      PAT_PEPPER: process.env.PAT_PEPPER,
    })
  );
'

# Always `wrangler deploy`: the configuration declares the Durable Object
# class in `exports`, which `wrangler versions upload` and gradual rollouts
# reject.
npx wrangler deploy --env "${environment}" --secrets-file "${secrets_file}"
