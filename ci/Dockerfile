# The image every CI step runs in: Cloudflare's Sandbox base image at the
# version @cloudflare/ci 0.2.0 pins (@cloudflare/sandbox 0.12.1), by digest
# so a re-pushed tag cannot change what runs. It carries git, curl, Node.js
# and Python; the step's own commands install anything else.
FROM docker.io/cloudflare/sandbox:1.0.3@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec
