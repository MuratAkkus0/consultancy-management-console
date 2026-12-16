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
check "demo hosts are exact before checkout" 'test "$WEB_HOST" = "demo.akkusstudio.com" && test "$API_HOST" = "demo-api.akkusstudio.com"'
check "demo hosts checked with the guard before SSH" 'demo_hosts_ok "$WEB_HOST" "$API_HOST"'
check "demo env file checked with the guard before upload" 'printf '"'"'%s\n'"'"' "$ENV_FILE" | demo_env_ok'
check "demo mail has its own sender" "'no-reply-demo@akkusstudio.com' || 'no-reply@akkusstudio.com'"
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

# --- demo guard (Aegis AKK-1022 F1/F2) ----------------------------------------
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RR="$ROOT/deploy/remote-release.sh"
# shellcheck source=deploy/demo-guard.sh
source "$ROOT/deploy/demo-guard.sh"

if grep -qE 'demo\.\*|demo-\*' "$WF" "$RR"; then
  fail "a demo.* / demo-* prefix match is still in the workflow or remote-release.sh"
else
  pass "no demo.* / demo-* prefix match left"
fi
if grep -qF 'demo_hosts_ok "$WEB_HOST" "$API_HOST"' "$RR" && grep -qF 'demo_env_ok < "$SHARED_DIR/.env"' "$RR" &&
  grep -qF 'demo_infra_env_ok "$INFRA_ENV"' "$RR"; then
  pass "remote-release.sh applies all three demo guards on the host"
else
  fail "remote-release.sh does not apply demo_hosts_ok, demo_env_ok and demo_infra_env_ok"
fi

ok() { # ok <name> <cmd...>: the command must succeed
  local name="$1"
  shift
  if "$@" 2>/dev/null; then pass "$name"; else fail "$name"; fi
}
refused() { # refused <name> <cmd...>: the command must fail
  local name="$1"
  shift
  if "$@" 2>/dev/null; then fail "$name (accepted)"; else pass "$name"; fi
}

ok "hosts: demo.akkusstudio.com + demo-api.akkusstudio.com" demo_hosts_ok demo.akkusstudio.com demo-api.akkusstudio.com
refused "hosts: demo.evil.com" demo_hosts_ok demo.evil.com demo-api.akkusstudio.com
refused "hosts: demo-x.other.com" demo_hosts_ok demo.akkusstudio.com demo-x.other.com
refused "hosts: demo.akkusstudio.com.evil.com" demo_hosts_ok demo.akkusstudio.com.evil.com demo-api.akkusstudio.com
refused "hosts: production hosts" demo_hosts_ok app.akkusstudio.com api.akkusstudio.com
refused "hosts: swapped" demo_hosts_ok demo-api.akkusstudio.com demo.akkusstudio.com
refused "hosts: empty" demo_hosts_ok "" ""

GOOD_ENV='APP_WEB_HOST=demo.akkusstudio.com
APP_DEFAULT_LANGUAGE=de
AWS_REGION=eu-central-1
AWS_STUDENT_DOCUMENTS_BUCKET_NAME=demo-unused
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=""'
env_ok() { printf '%s\n' "$1" | demo_env_ok; }
ok "env: demo env file with empty credentials" env_ok "$GOOD_ENV"
ok "env: placeholder demo-no-s3 credentials" env_ok "APP_WEB_HOST=demo.akkusstudio.com
AWS_ACCESS_KEY_ID=demo-no-s3
AWS_SECRET_ACCESS_KEY=\"demo-no-s3\""
refused "env: placeholder overridden by a later real value" env_ok "$GOOD_ENV
AWS_SECRET_ACCESS_KEY=demo-no-s3
AWS_SECRET_ACCESS_KEY=realvalue"
refused "env: placeholder as a prefix only" env_ok "$GOOD_ENV
AWS_SECRET_ACCESS_KEY=demo-no-s3x"
refused "env: production web host" env_ok "${GOOD_ENV/demo.akkusstudio.com/app.akkusstudio.com}"
refused "env: no APP_WEB_HOST" env_ok "AWS_ACCESS_KEY_ID="
refused "env: APP_WEB_HOST=demo.evil.com" env_ok "APP_WEB_HOST=demo.evil.com"
refused "env: later APP_WEB_HOST line wins" env_ok "$GOOD_ENV
APP_WEB_HOST=app.akkusstudio.com"
for line in 'AWS_ACCESS_KEY_ID=AKIAEXAMPLEEXAMPLE00' 'AWS_SECRET_ACCESS_KEY=x' 'AWS_SESSION_TOKEN=x' \
  'export AWS_SECRET_ACCESS_KEY="x"' '  AWS_ACCESS_KEY_ID = x' 'FIRM_S3_ROLE_ARN=arn:aws:iam::1:role/x' \
  'FIRM_S3_EXTERNAL_ID=x' 'S3_SSE_KMS_KEY_ID=x'; do
  refused "env: credential '${line%%=*}' set" env_ok "$GOOD_ENV
$line"
done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
infra_ok() { printf '%s\n' "$1" > "$TMP/app.env" && demo_infra_env_ok "$TMP/app.env"; }
GOOD_INFRA='DATABASE_URL=postgresql://consultancy:abc123@127.0.0.1:15440/consultancy
AWS_REDIS_URL=redis://:abc123@127.0.0.1:16390
APP_PORT=3040'
ok "app.env: demo Postgres and Valkey" infra_ok "$GOOD_INFRA"
refused "app.env: missing file" demo_infra_env_ok "$TMP/none.env"
refused "app.env: production Postgres port 15432" infra_ok "${GOOD_INFRA/15440/15432}"
refused "app.env: production Valkey port 16379" infra_ok "${GOOD_INFRA/16390/16379}"
refused "app.env: remote database host" infra_ok "${GOOD_INFRA/127.0.0.1:15440/db.example.com:15440}"
refused "app.env: query string with a second host" infra_ok "${GOOD_INFRA/consultancy
AWS/consultancy?host=db.example.com
AWS}"
refused "app.env: no DATABASE_URL" infra_ok "AWS_REDIS_URL=redis://:abc@127.0.0.1:16390"
refused "app.env: no AWS_REDIS_URL" infra_ok "DATABASE_URL=postgresql://c:p@127.0.0.1:15440/consultancy"
refused "app.env: later DATABASE_URL line wins" infra_ok "$GOOD_INFRA
DATABASE_URL=postgresql://c:p@127.0.0.1:15432/consultancy"

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all deploy workflow guard tests passed"
