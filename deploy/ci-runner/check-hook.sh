#!/bin/bash
# Checks on the CI Mac that the runner really runs the current fork guard
# (docs/runbooks/ci-runner.md, AKK-554 C1, AKK-557). Prints "hook-ok" and exits 0
# only if, inside the running runner container, as the runner user:
#   - ACTIONS_RUNNER_HOOK_JOB_STARTED is set and not under _work,
#   - it names a regular file (not a directory), owned by root, not writable,
#   - its sha256 equals that of job-started-hook.sh in this stack directory
#     (an outdated image fails: rebuild with start.sh).
# Run: ~/ci-runner/consultancy/check-hook.sh
set -euo pipefail
export PATH="$HOME/ci-runner/bin:$PATH"
export DOCKER_CONTEXT=colima-ci
here="$(cd "$(dirname "$0")" && pwd)"

want="$(shasum -a 256 "$here/job-started-hook.sh" | cut -d' ' -f1)"
# shellcheck disable=SC2016 # expanded by the shell in the container
docker compose -f "$here/docker-compose.yml" exec -T --user runner -e WANT="$want" runner sh -c '
  set -e
  h="$(printenv ACTIONS_RUNNER_HOOK_JOB_STARTED)" || { echo "hook-NOT-ok: ACTIONS_RUNNER_HOOK_JOB_STARTED unset"; exit 1; }
  case "$h" in /home/runner/_work/*) echo "hook-NOT-ok: $h is under _work"; exit 1;; esac
  test -f "$h" || { echo "hook-NOT-ok: $h is not a regular file"; exit 1; }
  test "$(stat -c %u "$h")" = 0 || { echo "hook-NOT-ok: $h is not owned by root"; exit 1; }
  ! test -w "$h" || { echo "hook-NOT-ok: $h is writable by $(id -un)"; exit 1; }
  got="$(sha256sum "$h" | cut -d" " -f1)"
  test "$got" = "$WANT" || { echo "hook-NOT-ok: $h sha256 $got, stack has $WANT (rebuild: start.sh)"; exit 1; }
  echo hook-ok
'
