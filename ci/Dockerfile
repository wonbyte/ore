# The image every CI step runs in: Cloudflare's Sandbox base image at the
# @cloudflare/sandbox version ci/package.json's overrides pin (0.12.14;
# @cloudflare/ci 0.2.0 itself pins 0.12.1, whose RPC transport dropped
# sessions and hung steps), by digest
# so a re-pushed tag cannot change what runs. It carries git 2.34, curl,
# Python and Node.js 22; the step's own commands install anything else.
FROM docker.io/cloudflare/sandbox:0.12.14@sha256:b8175e89ae5efd83987ffd5056f57c28c390fd5706d42ef70fb669e275248e7b

# Node.js 26, the LTS line ore itself targets (.nvmrc). It goes to its own
# directory and the container's PATH is left alone: the Sandbox's own
# processes (its JavaScript executor pools among them) keep the base
# image's Node.js, and ore-ci puts /opt/node/bin first on PATH for step
# commands only (ci/src/steps.ts). The
# tarball is checked against the SHA-256 from nodejs.org's SHASUMS256.txt
# for this release; Dependabot updates the base image above, not this
# version, so bump both lines together.
ARG NODE_VERSION=26.14.0
ARG NODE_SHA256=a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c
# Node.js 26's Linux binaries link against libatomic.so.1, which the base
# image (Ubuntu) does not ship; the first build failed without it. git-lfs
# lets pipelines (ore's own e2e) use Git LFS, and openssh-client lets them
# use git over SSH (ore's own smoke test checks ssh.wonbyte.dev with it).
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends libatomic1 git-lfs openssh-client; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 -o /tmp/node.tar.gz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz"; \
    echo "${NODE_SHA256}  /tmp/node.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/node; \
    tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1 --no-same-owner; \
    rm /tmp/node.tar.gz; \
    /opt/node/bin/node --version | grep -qx "v${NODE_VERSION}"

# Chromium for ore's own e2e, whose layout check (scripts/ui-audit.mjs)
# loads every page of the web UI in a browser. Playwright downloads the
# Chromium build its version names, with the system libraries and fonts it
# needs, to the directory scripts/e2e.sh points it at; the marker tells
# e2e that the image carries a browser, so a check that cannot start one
# fails instead of being skipped. The version must be the playwright
# devDependency in the root package.json (Dependabot leaves both alone):
# a different version looks for another Chromium build and e2e fails.
ARG PLAYWRIGHT_VERSION=1.63.0
RUN set -eux; \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers PATH="/opt/node/bin:${PATH}" \
      npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium; \
    rm -rf /var/lib/apt/lists/* /root/.npm; \
    echo "${PLAYWRIGHT_VERSION}" > /opt/pw-browsers/ore-ci-playwright; \
    chmod -R a+rX /opt/pw-browsers

# Docker, so a step can build container images (ore's own pipeline builds
# ore-ssh's and ore-ci's): Docker's engine, CLI, containerd and the buildx
# plugin (Wrangler's `containers build` passes buildx flags such as
# --load and --provenance), from Docker's apt repository at pinned
# versions. apt checks every package against Docker's signing key, and the
# key file is checked against its SHA-256 first (fingerprint 9DC8 5822 9FC7
# DD38 854A E2D8 8D81 803C 0EBF CD88, as docs.docker.com publishes it).
# The daemon is not started here: a step that needs it runs ore-docker
# (below), so steps without Docker pay nothing for it.
ARG DOCKER_APT_DIGEST=1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570
ARG DOCKER_VERSION=5:29.10.1-1~ubuntu.22.04~jammy
ARG CONTAINERD_VERSION=2.4.2-4~ubuntu.22.04~jammy
ARG BUILDX_VERSION=0.39.1-1~ubuntu.22.04~jammy
RUN set -eux; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL --retry 3 -o /etc/apt/keyrings/docker.asc \
      https://download.docker.com/linux/ubuntu/gpg; \
    echo "${DOCKER_APT_DIGEST}  /etc/apt/keyrings/docker.asc" | sha256sum -c -; \
    echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu jammy stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      "docker-ce=${DOCKER_VERSION}" "docker-ce-cli=${DOCKER_VERSION}" \
      "containerd.io=${CONTAINERD_VERSION}" \
      "docker-buildx-plugin=${BUILDX_VERSION}"; \
    rm -rf /var/lib/apt/lists/*; \
    docker buildx version
COPY ore-docker.sh /usr/local/bin/ore-docker
