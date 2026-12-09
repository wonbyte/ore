# The image every CI step runs in: Cloudflare's Sandbox base image at the
# version @cloudflare/ci 0.2.0 pins (@cloudflare/sandbox 0.12.1), by digest
# so a re-pushed tag cannot change what runs. It carries git 2.34, curl,
# Python and Node.js 22; the step's own commands install anything else.
FROM docker.io/cloudflare/sandbox:0.12.1@sha256:ea9b35e61c800eddbc4450fad333e5dd26033a06f7d36624388b0711bef9f8c5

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
