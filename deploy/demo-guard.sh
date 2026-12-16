# shellcheck shell=bash
#
# Guards of the German DEMO installation (AKK-1017, Aegis AKK-1022 F1/F2).
# Sourced, never executed: defines constants and functions only. Used by
#   - .github/workflows/deploy_vps.yml (before anything reaches the server)
#   - deploy/remote-release.sh on the host (from the extracted release)
#   - deploy/test/workflow-guards.test.sh (negative tests)
#
# A GitHub 'demo' environment that lacks a value falls back to the repository's
# production value. Every demo value is therefore compared with one exact
# expected value; no prefix match ('demo.*' also accepts demo.evil.com).
#
# Messages name keys only, never values: callers pass secret env files.

DEMO_WEB_HOST="demo.akkusstudio.com"
DEMO_API_HOST="demo-api.akkusstudio.com"
# Ports of demo-postgres / demo-valkey (deploy/infra/install-demo.sh).
DEMO_PG_PORT="15440"
DEMO_REDIS_PORT="16390"
# The only non-empty value a demo credential key may hold: a visible placeholder
# for keys the env schema requires (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY).
DEMO_NO_CREDENTIAL="demo-no-s3"

# demo_env_value <key>: reads an env file on stdin and prints the value systemd's
# EnvironmentFile would use: the last assignment wins; leading blanks, an
# 'export ' prefix, surrounding quotes and a trailing CR are dropped.
demo_env_value() {
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" |
    tail -n 1 | tr -d "\"'\r" | sed -E 's/[[:space:]]+$//'
}

# demo_hosts_ok <web-host> <api-host>
demo_hosts_ok() {
  if [ "$1" != "$DEMO_WEB_HOST" ] || [ "$2" != "$DEMO_API_HOST" ]; then
    echo "The demo serves exactly $DEMO_WEB_HOST and $DEMO_API_HOST (PUBLIC_WEB_HOST / PUBLIC_API_HOST of the 'demo' environment)." >&2
    return 1
  fi
}

# demo_env_ok: the demo's app .env on stdin (VPS_ENV_FILE before upload,
# shared/.env on the host). It must
#   - name the demo web host (APP_WEB_HOST), so production's file is refused;
#   - carry no cloud credential: document upload is off in the demo, so every
#     AWS_* / S3_* / FIRM_S3_* key that holds a key, secret, token, password,
#     role or external ID must be empty or the placeholder 'demo-no-s3'.
#     Anything else means a production value was copied in.
demo_env_ok() {
  local content web keys
  content="$(cat)"
  web="$(printf '%s\n' "$content" | demo_env_value APP_WEB_HOST)"
  if [ "$web" != "$DEMO_WEB_HOST" ]; then
    echo "The demo env file must set APP_WEB_HOST=$DEMO_WEB_HOST: this is not the demo's env file." >&2
    return 1
  fi
  # Credential keys whose value is neither empty nor the placeholder
  # $DEMO_NO_CREDENTIAL. Every such key is read with demo_env_value, so the
  # value systemd would load is the one judged.
  local key value
  keys=""
  for key in $(printf '%s\n' "$content" |
    sed -nE 's/^[[:space:]]*(export[[:space:]]+)?((AWS|S3|FIRM_S3)_[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD|ROLE_ARN|EXTERNAL_ID)[A-Z0-9_]*)[[:space:]]*=.*$/\2/p' |
    sort -u); do
    value="$(printf '%s\n' "$content" | demo_env_value "$key")"
    if [ -n "$value" ] && [ "$value" != "$DEMO_NO_CREDENTIAL" ]; then
      keys="$keys$key "
    fi
  done
  if [ -n "$keys" ]; then
    echo "The demo env file must not hold cloud credentials (upload is off in the demo); set these empty or to $DEMO_NO_CREDENTIAL: $keys" >&2
    return 1
  fi
}

# demo_infra_env_ok <app.env>: the units load ~/apps/demo-infra/app.env after
# .env, so its values win. It must point the app at the demo's own Postgres and
# Valkey on loopback. Whole-value match: no query string, which could carry a
# second host (e.g. '?host=' for node-postgres).
demo_infra_env_ok() {
  local db redis
  if [ ! -r "$1" ]; then
    echo "$1 is missing: run deploy/infra/install-demo.sh first." >&2
    return 1
  fi
  db="$(demo_env_value DATABASE_URL < "$1")"
  redis="$(demo_env_value AWS_REDIS_URL < "$1")"
  if [[ ! "$db" =~ ^postgres(ql)?://[^@/?#]*@127\.0\.0\.1:${DEMO_PG_PORT}/[A-Za-z0-9_]+$ ]]; then
    echo "DATABASE_URL in $1 must be the demo Postgres on 127.0.0.1:$DEMO_PG_PORT." >&2
    return 1
  fi
  if [[ ! "$redis" =~ ^rediss?://[^@/?#]*@127\.0\.0\.1:${DEMO_REDIS_PORT}(/[0-9]+)?$ ]]; then
    echo "AWS_REDIS_URL in $1 must be the demo Valkey on 127.0.0.1:$DEMO_REDIS_PORT." >&2
    return 1
  fi
}
