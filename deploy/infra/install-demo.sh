#!/usr/bin/env bash
#
# Sets up the Postgres + Valkey of the German DEMO installation (AKK-1017) in
# otto_agent's rootless Docker, next to production and sharing nothing with it:
#
#   ~/apps/demo-infra/{compose.yaml,.env,app.env}   (all mode 600)
#   containers demo-postgres (127.0.0.1:15440), demo-valkey (127.0.0.1:16390)
#   volumes of compose project demo-infra, memory caps 384m / 96m,
#   Valkey --maxmemory 64mb; ports 3040 (backend) and 3041 (frontend) must be free
#   APP_PORT=3040 for the demo backend (deploy/remote-release.sh <..> demo)
#
# Run once as otto_agent from a checkout or release of this repo:
#   bash deploy/infra/install-demo.sh
# Re-running keeps the passwords and the data. Synthetic data only, no S3
# backup (the deploy takes a local dump before migrating).
#
# Production's ~/apps/consultancy-infra is never read or written here.
# NEVER use 'set -x': the trace would print the generated passwords.
set -euo pipefail

[ "$(id -u)" -ne 0 ] || { echo "Run as otto_agent, not root." >&2; exit 1; }

PREFIX="demo"
PG_PORT=15440
VALKEY_PORT=16390
APP_PORT=3040
# The demo frontend's port (deploy_vps.yml of the frontend repo, demo-frontend.service).
WEB_PORT=3041
# The demo Valkey container is capped at 96m (compose.limits.yaml below), so
# production's '--maxmemory 256mb' becomes 64mb, leaving room for overhead.
VALKEY_MAXMEMORY=64mb
SRC="$(cd "$(dirname "$0")" && pwd)"
INFRA_DIR="$HOME/apps/$PREFIX-infra"
export DOCKER_HOST="${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock}"
export PG_PORT VALKEY_PORT

# The ports must be free, or ours already (a re-run).
# The app ports may be held by the demo's own running services (a re-run).
for port in "$PG_PORT" "$VALKEY_PORT" "$APP_PORT" "$WEB_PORT"; do
  if ss -ltnH "( sport = :$port )" | grep -q . \
    && ! docker ps --format '{{.Names}} {{.Ports}}' | grep -q "^$PREFIX-.*:$port->"; then
    case "$port" in
      "$APP_PORT") own="$PREFIX-backend.service" ;;
      "$WEB_PORT") own="$PREFIX-frontend.service" ;;
      *) own="" ;;
    esac
    if [ -z "$own" ] || ! systemctl --user is-active --quiet "$own"; then
      echo "Port $port is already in use by something else." >&2
      exit 1
    fi
  fi
done

umask 077
install -d -m 700 "$INFRA_DIR"

# The production compose file with the demo's names and a memory cap per
# service. Rendered, so the demo follows the same images and settings.
sed -e "s/^name: consultancy-infra\$/name: $PREFIX-infra/" \
  -e "s/container_name: consultancy-/container_name: $PREFIX-/" \
  -e "s/--maxmemory 256mb/--maxmemory $VALKEY_MAXMEMORY/" \
  "$SRC/compose.yaml" > "$INFRA_DIR/compose.yaml.tmp"
grep -q "^name: $PREFIX-infra\$" "$INFRA_DIR/compose.yaml.tmp" || { echo "compose.yaml has no 'name: consultancy-infra' line." >&2; exit 1; }
if grep -q 'container_name: consultancy-' "$INFRA_DIR/compose.yaml.tmp"; then
  echo "A production container name is left in the demo compose file." >&2
  exit 1
fi
if ! grep -q -- "--maxmemory $VALKEY_MAXMEMORY " "$INFRA_DIR/compose.yaml.tmp"; then
  echo "compose.yaml has no '--maxmemory 256mb' to lower to $VALKEY_MAXMEMORY for the demo." >&2
  exit 1
fi
mv "$INFRA_DIR/compose.yaml.tmp" "$INFRA_DIR/compose.yaml"
cat > "$INFRA_DIR/compose.limits.yaml" <<'EOF'
# Memory caps of the demo (AKK-1017): production must never be starved.
services:
  postgres:
    mem_limit: 384m
  valkey:
    mem_limit: 96m
EOF
chmod 600 "$INFRA_DIR/compose.yaml" "$INFRA_DIR/compose.limits.yaml"

gen_password() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
if [ ! -s "$INFRA_DIR/.env" ]; then
  {
    printf 'POSTGRES_PASSWORD=%s\n' "$(gen_password)"
    printf 'VALKEY_PASSWORD=%s\n' "$(gen_password)"
  } > "$INFRA_DIR/.env"
  echo "Generated new demo passwords in $INFRA_DIR/.env"
else
  echo "Keeping the existing demo passwords in $INFRA_DIR/.env"
fi
chmod 600 "$INFRA_DIR/.env"

read_key() { sed -n "s/^$1=//p" "$INFRA_DIR/.env" | tail -n 1; }
pg_password="$(read_key POSTGRES_PASSWORD)"
valkey_password="$(read_key VALKEY_PASSWORD)"
if [ -z "$pg_password" ] || [ -z "$valkey_password" ]; then
  echo "$INFRA_DIR/.env lacks POSTGRES_PASSWORD or VALKEY_PASSWORD." >&2
  exit 1
fi

tmp_app_env="$(mktemp "$INFRA_DIR/.app.env.XXXXXX")"
{
  printf 'DATABASE_URL=postgresql://consultancy:%s@127.0.0.1:%s/consultancy\n' "$pg_password" "$PG_PORT"
  printf 'AWS_REDIS_URL=redis://:%s@127.0.0.1:%s\n' "$valkey_password" "$VALKEY_PORT"
  printf 'APP_PORT=%s\n' "$APP_PORT"
} > "$tmp_app_env"
chmod 600 "$tmp_app_env"
mv "$tmp_app_env" "$INFRA_DIR/app.env"
unset pg_password valkey_password

compose() {
  docker compose --project-directory "$INFRA_DIR" -f "$INFRA_DIR/compose.yaml" \
    -f "$INFRA_DIR/compose.limits.yaml" --env-file "$INFRA_DIR/.env" "$@"
}
compose up -d --wait --wait-timeout 120

for port in "$PG_PORT" "$VALKEY_PORT"; do
  if grep -qv '^127\.0\.0\.1:' < <(ss -ltnH "( sport = :$port )" | awk '{print $4}'); then
    echo "Port $port is listening on a non-loopback address. Stopping the demo stack." >&2
    compose stop
    exit 1
  fi
done

compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' "$PREFIX-postgres" "$PREFIX-valkey"
