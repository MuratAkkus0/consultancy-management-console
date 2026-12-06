#!/bin/bash
# Job-started hook of this repository's self-hosted runner (AKK-554, Aegis AKK-552 C1).
#
# The runner runs this script before every job (ACTIONS_RUNNER_HOOK_JOB_STARTED in
# docker-compose.yml); a non-zero exit fails the job before any of its steps run.
# It is the runner-side fork guard: for pull_request events GitHub runs the
# workflow file from the PR itself, so a fork PR can set runs-on to this runner's
# labels and no expression in the workflow can stop it. This script can, because
# it is baked into the runner image as a root-owned 0555 file (Dockerfile), never
# taken from the job's checkout (_work), so the PR's checkout and workflow file
# cannot change it. It does not stop a job that already runs: such a job can
# disable it (sudo, runner-owned runner install, privileged dind). It keeps
# untrusted fork PRs off an untampered runner.
#
# Allowed: push, workflow_dispatch, and pull_request whose head repository is
# this repository. Everything else (fork PRs, pull_request_target, issue_comment,
# workflow_run, ...) exits 1. Fails closed when the event file is missing or
# unreadable.
set -euo pipefail

deny() {
  echo "job-started-hook: refusing job: $*" >&2
  exit 1
}

event="${GITHUB_EVENT_NAME:-}"
repo="${GITHUB_REPOSITORY:-}"
[ -n "$repo" ] || deny "GITHUB_REPOSITORY is not set"

case "$event" in
  push | workflow_dispatch)
    exit 0
    ;;
  pull_request)
    path="${GITHUB_EVENT_PATH:-}"
    if [ -z "$path" ] || [ ! -r "$path" ]; then
      deny "event payload GITHUB_EVENT_PATH is not readable"
    fi
    command -v jq >/dev/null 2>&1 || deny "jq is not installed"
    head_repo="$(jq -r '.pull_request.head.repo.full_name // empty' "$path")" ||
      deny "event payload is not valid JSON"
    [ "$head_repo" = "$repo" ] ||
      deny "pull_request from '${head_repo:-unknown}', not from $repo (fork PRs never run here)"
    exit 0
    ;;
  *)
    deny "event '${event:-unset}' is not allowed on this runner"
    ;;
esac
