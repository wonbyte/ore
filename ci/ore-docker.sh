#!/bin/sh
# Starts the Docker daemon for the CI step that runs it, and returns once
# the daemon answers: `ore-docker && docker build ...`. Safe to run twice.
#
# Cloudflare Containers run Docker inside a sandbox as Cloudflare documents
# for Docker-in-Docker (developers.cloudflare.com/sandbox/sdk/guides/
# docker-in-docker): containers may not change iptables, so the daemon
# starts without iptables rules or IP forwarding, and manages cgroups
# itself since there is no systemd. Builds and containers then need the
# host's network: `docker build --network=host`, and for Wrangler's
# `containers build`, WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST=1.
#
# The daemon is started in its own session with its output in a log file,
# so it holds none of the step's output streams: the step's command can
# end while the daemon still runs, and the step's container goes with it.
set -eu

if docker version >/dev/null 2>&1; then
  exit 0
fi

log=/var/log/ore-dockerd.log
setsid dockerd \
  --iptables=false \
  --ip6tables=false \
  --ip-forward=false \
  --exec-opt native.cgroupdriver=cgroupfs \
  </dev/null >"${log}" 2>&1 &

if ! timeout 60 sh -c 'until docker version >/dev/null 2>&1; do sleep 0.2; done'; then
  echo "ore-docker: the Docker daemon did not start within 60 seconds; its log:" >&2
  tail -n 50 "${log}" >&2 || true
  exit 1
fi
echo "ore-docker: Docker $(docker version --format '{{.Server.Version}}') is ready"
