# The image every CI step runs in: Cloudflare's Sandbox base image at the
# version @cloudflare/ci 0.2.0 pins (@cloudflare/sandbox 0.12.1), by digest
# so a re-pushed tag cannot change what runs. It carries git, curl, Node.js
# and Python; the step's own commands install anything else.
FROM docker.io/cloudflare/sandbox:0.12.1@sha256:ea9b35e61c800eddbc4450fad333e5dd26033a06f7d36624388b0711bef9f8c5
