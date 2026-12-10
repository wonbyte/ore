#!/usr/bin/env bash
# Builds and pushes ore's container images to Cloudflare's registry, each
# under the tag of its sources (scripts/image-tag.mjs), skipping a tag the
# registry already has: ore-ssh (ssh/) and ore-ci (ci/Dockerfile, the image
# CI steps run in). ore's pipeline runs it before it deploys (the "images"
# step in .ore/ci.json); a deploy then only references the images.
#
# Usage: scripts/build-images.sh
#
# Required environment: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID,
# read by Wrangler. Building needs Docker: in a CI step, ore-docker (in
# the ore-ci image, ci/ore-docker.sh) starts it, and only when an image
# has to be built.
set -euo pipefail

cd "$(dirname "$0")/.."

for var in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID; do
  if [ -z "${!var:-}" ]; then
    echo "build-images: ${var} is not set" >&2
    exit 2
  fi
done

# Whether the registry has <name>:<tag>. Wrangler lists each repository
# with its tags as JSON; a failure to list counts as "absent", so the image
# is built and pushed again (pushing an existing tag is harmless).
has_image() {
  local name="$1" tag="$2"
  npx wrangler containers images list --filter "${name}" --json 2>/dev/null |
    NAME="${name}" TAG="${tag}" node -e '
      let text = "";
      process.stdin.on("data", (chunk) => (text += chunk));
      process.stdin.on("end", () => {
        let listed = [];
        try { listed = JSON.parse(text); } catch {}
        const found = listed.some(
          (entry) =>
            (entry.name === process.env.NAME ||
              String(entry.name).endsWith(`/${process.env.NAME}`)) &&
            (entry.tags ?? []).includes(process.env.TAG),
        );
        process.exit(found ? 0 : 1);
      });
    '
}

docker_started=false
build() {
  local image="$1" name="$2" dir="$3" tag
  tag="$(node scripts/image-tag.mjs "${image}")"
  if has_image "${name}" "${tag}"; then
    echo "build-images: ${name}:${tag} is already in the registry"
    return
  fi
  if [ "${docker_started}" = false ]; then
    if command -v ore-docker >/dev/null 2>&1; then ore-docker; fi
    docker_started=true
  fi
  echo "build-images: building and pushing ${name}:${tag}"
  # Docker inside a Cloudflare Container has no iptables, so builds use the
  # host's network (ci/ore-docker.sh).
  WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST=1 \
    npx wrangler containers build "${dir}" -t "${name}:${tag}" -p
}

build ssh ore-ssh ssh
build ci ore-ci ci
