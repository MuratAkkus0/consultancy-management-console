#!/bin/bash
# Tests job-started-hook.sh against synthetic event payloads (AKK-554, C1).
# Run: bash deploy/ci-runner/test-job-started-hook.sh   (needs jq)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
hook="$here/job-started-hook.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

repo="MuratAkkus0/consultancy-management-console"
printf '{"pull_request":{"head":{"repo":{"full_name":"attacker/consultancy-management-console"}}}}' >"$tmp/fork-pr.json"
printf '{"pull_request":{"head":{"repo":{"full_name":"%s"}}}}' "$repo" >"$tmp/same-repo-pr.json"
printf '{"pull_request":{"head":{"repo":null}}}' >"$tmp/deleted-fork-pr.json"
printf '{"ref":"refs/heads/master"}' >"$tmp/push.json"
printf '{"comment":{"body":"run"},"issue":{"number":1}}' >"$tmp/issue-comment.json"
printf 'not json' >"$tmp/broken.json"

failures=0
# check <name> <expected exit> <event name> <payload file>
check() {
  local got=0
  GITHUB_EVENT_NAME="$3" GITHUB_EVENT_PATH="$4" GITHUB_REPOSITORY="$repo" \
    bash "$hook" >/dev/null 2>&1 || got=$?
  if [ "$got" = "$2" ]; then
    echo "PASS $1 -> $got"
  else
    echo "FAIL $1 -> $got (expected $2)"
    failures=$((failures + 1))
  fi
}

check "fork PR" 1 pull_request "$tmp/fork-pr.json"
check "same-repo PR" 0 pull_request "$tmp/same-repo-pr.json"
check "PR from deleted fork" 1 pull_request "$tmp/deleted-fork-pr.json"
check "PR, missing payload" 1 pull_request "$tmp/missing.json"
check "PR, invalid payload" 1 pull_request "$tmp/broken.json"
check "push" 0 push "$tmp/push.json"
check "workflow_dispatch" 0 workflow_dispatch "$tmp/push.json"
check "issue_comment" 1 issue_comment "$tmp/issue-comment.json"
check "pull_request_target" 1 pull_request_target "$tmp/fork-pr.json"
check "no event name" 1 "" "$tmp/push.json"

[ "$failures" = 0 ] || { echo "$failures check(s) failed"; exit 1; }
echo "all checks passed"
