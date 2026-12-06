#!/usr/bin/env bash
#
# Guards in .github/workflows/deploy_vps.yml (AKK-543): the job runs in the
# installation's protected environment and concurrency group, only a commit
# that is on master is signed (Aegis R3, checked before 'Sign release'), and
# the VPS host key is pinned, never trusted on first use (Aegis R4).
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
check "job runs in the installation's environment" 'environment: ${{ inputs.installation }}'
check "concurrency group per installation" 'group: deploy-vps-${{ inputs.installation }}'
check "full history for the master check" "fetch-depth: 0"
check "master check uses merge-base --is-ancestor" "git merge-base --is-ancestor HEAD origin/master"

master="$(line_of '- name: Require a commit that is on master')"
sign="$(line_of '- name: Sign release')"
checkout="$(line_of '- uses: actions/checkout@')"
if [ -n "$master" ] && [ -n "$sign" ] && [ -n "$checkout" ] && [ "$checkout" -lt "$master" ] && [ "$master" -lt "$sign" ]; then
  pass "master check runs after checkout and before 'Sign release' (lines $checkout < $master < $sign)"
else
  fail "master check order: checkout=$checkout master=$master sign=$sign"
fi

if grep -q 'ssh-keyscan' "$WF"; then
  fail "ssh-keyscan is still used (host key trusted on first use)"
else
  pass "no ssh-keyscan: the host key is never trusted on first use"
fi
check "empty VPS_KNOWN_HOSTS fails the job" 'if [ -z "$VPS_KNOWN_HOSTS" ]; then'
if grep -q "StrictHostKeyChecking yes" "$WF"; then pass "StrictHostKeyChecking yes"; else fail "StrictHostKeyChecking is not yes"; fi

if grep -nE "secrets\.(DEPLOY_SIGNING_KEY|VPS_ENV_FILE)" "$WF" > /dev/null && grep -qF 'environment: ${{ inputs.installation }}' "$WF"; then
  pass "signing key / env file are read only in the environment-bound job"
else
  fail "signing key or env file not found"
fi
if grep -q 'bash -s' "$WF" || grep -qE '^\s*scp ' "$WF"; then
  fail "the old 'bash -s' / scp deploy path is still present"
else
  pass "no 'bash -s' or scp: deploys go through the gate only"
fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all deploy workflow guard tests passed"
