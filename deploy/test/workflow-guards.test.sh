#!/usr/bin/env bash
#
# Guards in .github/workflows/deploy_vps.yml (otto_agent flow, AKK-1017): the
# job runs in the installation's environment and concurrency group, only a
# commit that is on master is deployed (Aegis R3, checked before anything
# reaches the server), the VPS host key is pinned, never trusted on first use
# (Aegis R4), and a demo deploy cannot pick up production's hosts or env file.
# Plain grep on the workflow file; no network.
#
#   bash deploy/test/workflow-guards.test.sh
#
# The patterns are literal workflow text (${{ ... }}, $VPS_KNOWN_HOSTS), hence
# single quotes and SC2016 off for this file.
# shellcheck disable=SC2016
set -euo pipefail

WF="$(cd "$(dirname "$0")/../.." && pwd)/.github/workflows/deploy_vps.yml"
FAILS=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  FAILS=$((FAILS + 1))
}
line_of() { grep -nF -- "$1" "$WF" | head -n 1 | cut -d: -f1; }

check() { # check <name> <fixed string>
  if grep -qF -- "$2" "$WF"; then pass "$1"; else fail "$1 (missing: $2)"; fi
}

check "installation input" "installation:"
check "demo is an installation option" "- demo"
check "job runs in the installation's environment" 'environment: ${{ inputs.installation }}'
check "concurrency group per installation" 'group: deploy-vps-${{ inputs.installation }}'
check "full history for the master check" "fetch-depth: 0"
check "master check uses merge-base --is-ancestor" "git merge-base --is-ancestor HEAD origin/master"
check "demo requires CMP_INSTALLATION=demo" 'test "$ENV_INSTALLATION" = "demo"'
check "demo refuses non-demo host names" "demo.* | demo-*) ;;"
check "demo env file must name the demo web host" 'grep -qxF "APP_WEB_HOST=$WEB_HOST"'
check "installation passed to remote-release.sh" '"$SHA" "$WEB_HOST" "$API_HOST" "$INST" < deploy/remote-release.sh'

master="$(line_of '- name: Require a commit that is on master')"
upload="$(line_of '- name: Upload environment file')"
checkout="$(line_of '- uses: actions/checkout@')"
if [ -n "$master" ] && [ -n "$upload" ] && [ -n "$checkout" ] && [ "$checkout" -lt "$master" ] && [ "$master" -lt "$upload" ]; then
  pass "master check runs after checkout and before anything is uploaded (lines $checkout < $master < $upload)"
else
  fail "master check order: checkout=$checkout master=$master upload=$upload"
fi

if grep -q 'ssh-keyscan' "$WF"; then
  fail "ssh-keyscan is still used (host key trusted on first use)"
else
  pass "no ssh-keyscan: the host key is never trusted on first use"
fi
check "empty VPS_KNOWN_HOSTS fails the job" 'if [ -z "$VPS_KNOWN_HOSTS" ]; then'
if grep -q "StrictHostKeyChecking yes" "$WF"; then pass "StrictHostKeyChecking yes"; else fail "StrictHostKeyChecking is not yes"; fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all deploy workflow guard tests passed"
