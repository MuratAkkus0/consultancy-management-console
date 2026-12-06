#!/usr/bin/env bash
#
# Provisions the consultancy Postgres + Valkey and the daily backup timer of
# ONE installation. Runs ON THE VPS as that installation's user cmp_<inst>
# (no sudo), by hand, once, and again after any change in this folder.
# Idempotent. Usage, from a copy of this folder (root runs it for the user,
# who has no SSH key; docs/runbooks/vps-deploy.md):
#   runuser -u cmp_<inst> -- bash deploy/infra/install.sh
#
# Each installation gets its own containers in its own rootless Docker
# (AKK-543, item 4): never one shared Postgres. The loopback ports come from
# the root-owned /etc/cmp/installations/<inst>.conf (deploy/host/provision.sh).
#
# Not wired into remote-release.sh on purpose: the database outlives every
# release, so an app deploy must not be able to recreate or reconfigure it.
#
# Secrets: the two passwords are generated here on first run and stay on this
# host (~/apps/consultancy-infra/.env, mode 600). They are never printed.
# The S3 backup credentials (backup-s3.env, mode 600) must already be there.
# app.env, also written here, gives the backend DATABASE_URL and AWS_REDIS_URL,
# so neither has to be in the VPS_ENV_FILE GitHub secret.
#
# NEVER use 'set -x' here: the trace would print the passwords.
set -euo pipefail

[ "$(id -u)" -ne 0 ] || { echo "Run as the installation user (cmp_<inst>), not root." >&2; exit 1; }

USER_NAME="$(id -un)"
INST="${USER_NAME#cmp_}"
CONF="/etc/cmp/installations/$INST.conf"
if [ "$INST" = "$USER_NAME" ] || [ ! -r "$CONF" ]; then
  echo "Run as an installation user cmp_<inst> that has $CONF (deploy/host/provision.sh)." >&2
  exit 1
fi
conf_get() { sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
if [ "$(conf_get CMP_USER)" != "$USER_NAME" ]; then
  echo "$CONF belongs to $(conf_get CMP_USER), not $USER_NAME." >&2
  exit 1
fi

SRC="$(cd "$(dirname "$0")" && pwd)"
INFRA_DIR="$HOME/apps/consultancy-infra"
UNIT_DIR="$HOME/.config/systemd/user"
export DOCKER_HOST="${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock}"

PG_PORT="$(conf_get PG_PORT)"
VALKEY_PORT="$(conf_get VALKEY_PORT)"
APP_PORT="$(conf_get APP_PORT)"
for port in "$PG_PORT" "$VALKEY_PORT" "$APP_PORT"; do
  if [[ ! "$port" =~ ^[0-9]{4,5}$ ]] || [ "$port" -lt 1024 ] || [ "$port" -gt 65535 ]; then
    echo "PG_PORT / VALKEY_PORT / APP_PORT in $CONF must be port numbers >= 1024." >&2
    exit 1
  fi
done
# compose.yaml publishes these two.
export PG_PORT VALKEY_PORT

umask 077
install -d -m 700 "$INFRA_DIR"
install -d -m 755 "$UNIT_DIR"

# Every backup is copied to S3 and fails without these credentials. They are
# placed by hand, never generated here and never in git: see "Off-host copy"
# in docs/runbooks/vps-deploy.md. Checked first, so nothing changes without it.
if [ ! -s "$INFRA_DIR/backup-s3.env" ]; then
  echo "$INFRA_DIR/backup-s3.env is missing; the backup would fail. See docs/runbooks/vps-deploy.md (Off-host copy)." >&2
  exit 1
fi
chmod 600 "$INFRA_DIR/backup-s3.env"

install -m 600 "$SRC/compose.yaml" "$INFRA_DIR/compose.yaml"
install -m 700 "$SRC/consultancy-backup" "$INFRA_DIR/consultancy-backup"

# --- secrets ----------------------------------------------------------------
# Hex only: safe inside a URL and inside the quoted Valkey config line.
gen_password() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

if [ ! -s "$INFRA_DIR/.env" ]; then
  {
    printf 'POSTGRES_PASSWORD=%s\n' "$(gen_password)"
    printf 'VALKEY_PASSWORD=%s\n' "$(gen_password)"
  } > "$INFRA_DIR/.env"
  echo "Generated new passwords in $INFRA_DIR/.env"
else
  echo "Keeping the existing passwords in $INFRA_DIR/.env"
fi
chmod 600 "$INFRA_DIR/.env"

# Read without sourcing: the file is data, not a script.
read_key() { sed -n "s/^$1=//p" "$INFRA_DIR/.env" | tail -n 1; }
pg_password="$(read_key POSTGRES_PASSWORD)"
valkey_password="$(read_key VALKEY_PASSWORD)"
if [ -z "$pg_password" ] || [ -z "$valkey_password" ]; then
  echo "$INFRA_DIR/.env lacks POSTGRES_PASSWORD or VALKEY_PASSWORD." >&2
  exit 1
fi

# Rewritten on every run so it always matches .env and the conf. The backend
# units list it after shared/.env, so these keys win: the database URLs and
# this installation's backend port.
tmp_app_env="$(mktemp "$INFRA_DIR/.app.env.XXXXXX")"
{
  printf 'DATABASE_URL=postgresql://consultancy:%s@127.0.0.1:%s/consultancy\n' "$pg_password" "$PG_PORT"
  printf 'AWS_REDIS_URL=redis://:%s@127.0.0.1:%s\n' "$valkey_password" "$VALKEY_PORT"
  printf 'APP_PORT=%s\n' "$APP_PORT"
} > "$tmp_app_env"
chmod 600 "$tmp_app_env"
mv "$tmp_app_env" "$INFRA_DIR/app.env"
unset pg_password valkey_password

# --- containers -------------------------------------------------------------
# POSTGRES_PASSWORD only takes effect when the volume is first initialised;
# a later change in .env does not change the database password.
docker compose --project-directory "$INFRA_DIR" -f "$INFRA_DIR/compose.yaml" \
  --env-file "$INFRA_DIR/.env" up -d --wait --wait-timeout 120

# Published on loopback only, never on a public interface.
for port in "$PG_PORT" "$VALKEY_PORT"; do
  if grep -qv '^127\.0\.0\.1:' < <(ss -ltnH "( sport = :$port )" | awk '{print $4}'); then
    echo "Port $port is listening on a non-loopback address. Stopping the stack." >&2
    docker compose --project-directory "$INFRA_DIR" -f "$INFRA_DIR/compose.yaml" \
      --env-file "$INFRA_DIR/.env" stop
    exit 1
  fi
done

# --- backup timer -----------------------------------------------------------
for unit in consultancy-backup.service consultancy-backup.timer consultancy-backup-failed.service; do
  install -m 644 "$SRC/$unit" "$UNIT_DIR/$unit"
done
systemctl --user daemon-reload
systemctl --user enable --now consultancy-backup.timer

# One run now, so a broken backup shows up here and not at 03:30.
systemctl --user start consultancy-backup.service
echo "Backups on disk: $(find "$HOME/backups/consultancy" -maxdepth 1 -type f -name 'consultancy-*.dump' | wc -l)"

docker compose --project-directory "$INFRA_DIR" -f "$INFRA_DIR/compose.yaml" \
  --env-file "$INFRA_DIR/.env" ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
systemctl --user list-timers consultancy-backup.timer --no-pager
