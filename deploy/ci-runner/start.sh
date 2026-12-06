#!/bin/bash
# Starts this repository's CI runner on the CI Mac (docs/runbooks/ci-runner.md).
# Installed to ~/ci-runner/consultancy/. Run by the LaunchAgent at login and by
# hand after setup. The Colima VM is the one ~/ci-runner/stack/start.sh starts;
# start it here too, with the same settings, in case this script runs first.
set -euo pipefail
export PATH="$HOME/ci-runner/bin:$PATH"
here="$(cd "$(dirname "$0")" && pwd)"

if ! colima status --profile ci >/dev/null 2>&1; then
  colima start --profile ci --vm-type vz --vz-rosetta --cpu 7 --memory 12 --disk 200 --runtime docker
fi
export DOCKER_CONTEXT=colima-ci
docker compose -f "$here/docker-compose.yml" up -d --build
# Keep the disk in check: drop images and build cache unused for a week.
docker compose -f "$here/docker-compose.yml" exec -T dind docker system prune -af --filter until=168h >/dev/null || true
