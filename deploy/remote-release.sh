#!/usr/bin/env bash
#
# Runs ON THE VPS as the deploy user (otto_agent), rootless. Streamed via:
#   ssh vps 'bash -s' -- <sha> <web-host> <api-host> < this-file
#
# The app runs as a systemd USER service (linger is on), Postgres and Valkey in
# the same user's rootless Docker (deploy/infra). The only privileged command
# is 'sudo -n systemctl reload caddy'. Runbook: docs/runbooks/vps-deploy.md
#
# NEVER use 'set -x' here: the trace would leak env values into the Actions log.
set -euo pipefail

APP_ROOT="$HOME/apps/consultancy-backend"
INFRA_DIR="$HOME/apps/consultancy-infra"
INFRA_ENV="$INFRA_DIR/app.env"
CURRENT_LINK="$APP_ROOT/current"
RELEASE_SHA="${1:?"release sha is required"}"
# Public hostnames of this installation (GitHub variables PUBLIC_WEB_HOST and
# PUBLIC_API_HOST). They are rendered into the Caddy template below.
WEB_HOST="${2:?"web host is required"}"
API_HOST="${3:?"api host is required"}"
RELEASES_DIR="$APP_ROOT/releases"
RELEASE_DIR="$RELEASES_DIR/$RELEASE_SHA"
SHARED_DIR="$APP_ROOT/shared"
SERVICE_NAME="consultancy-backend.service"
UNIT_DIR="$HOME/.config/systemd/user"
# Installed from every release. The backup units are not here: they belong to
# deploy/infra/install.sh, so an app deploy cannot change them.
USER_UNITS=(
  consultancy-backend.service
  consultancy-s3-deadletter-check.service
  consultancy-s3-deadletter-check.timer
  consultancy-s3-deadletter-alert.service
)
DEADLETTER_TIMER="consultancy-s3-deadletter-check.timer"
BACKUP_SERVICE="consultancy-backup.service"
INFRA_CONTAINERS=(consultancy-postgres consultancy-valkey)
KEEP_RELEASES=5

PREVIOUS_RELEASE=""

# A non-login ssh session may lack these; systemctl --user and the rootless
# docker CLI both need them. node lives in ~/.local/bin on this host.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DOCKER_HOST="${DOCKER_HOST:-unix://$XDG_RUNTIME_DIR/docker.sock}"
export PATH="$HOME/.local/bin:$PATH"

# Caddy fronts the app, so a direct port check only proves half the path.
# Both come from APP_PORT in shared/.env once it is known to exist (below).
APP_PORT=""
HEALTH_URL=""

# This repo owns exactly this one site file, holding both hosts of the
# installation. The frontend repo deploys no Caddy config.
CADDY_TEMPLATE="$RELEASE_DIR/deploy/caddy/consultancy.caddy"
CADDY_SRC=""
CADDY_DEST="/etc/caddy/sites/otto/consultancy.caddy"
CADDY_BACKUP=""
# Set once update_caddy has written CADDY_DEST; restore_caddy undoes only that.
CADDY_CHANGED=""

PUBLIC_HOST="$API_HOST"
PUBLIC_HEALTH_URL="https://$PUBLIC_HOST/health"

# An EXIT trap decides the script's exit status whenever the script ends without
# an explicit 'exit', so this must not end on a false test: '[ -n "" ] && rm'
# returns 1 and would fail a deploy that actually succeeded.
cleanup() {
  if [ -n "$CADDY_BACKUP" ]; then
    rm -f "$CADDY_BACKUP"
  fi
  if [ -n "$CADDY_SRC" ]; then
    rm -f "$CADDY_SRC"
  fi
}
trap cleanup EXIT

# A bare DNS name only: anything else (a scheme, a path, a space, a Caddy brace)
# would change the meaning of the rendered site file.
is_hostname() {
  [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$ ]]
}

for host in "$WEB_HOST" "$API_HOST"; do
  if ! is_hostname "$host"; then
    echo "Not a hostname: '$host'. Set PUBLIC_WEB_HOST / PUBLIC_API_HOST to bare host names." >&2
    exit 1
  fi
done

if [ "$WEB_HOST" = "$API_HOST" ]; then
  echo "PUBLIC_WEB_HOST and PUBLIC_API_HOST must differ." >&2
  exit 1
fi

# The SHA becomes a directory name and a unit name.
if [[ ! "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Not a full commit SHA: '$RELEASE_SHA'." >&2
  exit 1
fi

check_health() {
  for attempt in {1..12}; do
    if curl \
      --fail \
      --silent \
      --show-error \
      "$HEALTH_URL" >/dev/null; then
      echo "Application is healthy."
      return 0
    fi
    echo "Health check failed (attempt $attempt/12)"
    sleep 5
  done
  return 1
}

check_public_health() {
  # --resolve pins the connection to loopback while still sending the real
  # hostname, so this tests Caddy's routing and certificate rather than the
  # provider's hairpin NAT or the public DNS path.
  for attempt in {1..6}; do
    if curl \
      --fail \
      --silent \
      --show-error \
      --resolve "$PUBLIC_HOST:443:127.0.0.1" \
      "$PUBLIC_HEALTH_URL" >/dev/null; then
      echo "Public endpoint is healthy: $PUBLIC_HEALTH_URL"
      return 0
    fi
    echo "Public health check failed (attempt $attempt/6)"
    sleep 5
  done
  return 1
}

reload_caddy() {
  # Validate the whole Caddyfile, not just this fragment: a fragment can be
  # valid on its own and still collide with another site block. A reload of a
  # broken config would take down every host at once.
  local out
  out="$(caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)" || {
    echo "caddy validate failed:" >&2
    echo "$out" | tail -20 >&2
    return 1
  }
  # -n: fail instead of hanging on a password prompt.
  sudo -n systemctl reload caddy
  echo "Caddy reloaded."
}

render_caddy() {
  if [ ! -f "$CADDY_TEMPLATE" ]; then
    echo "Caddy site template missing from the release: $CADDY_TEMPLATE" >&2
    return 1
  fi

  CADDY_SRC="$(mktemp)" || return 1
  # Both hosts passed is_hostname and APP_PORT is digits only, so none of them
  # holds a sed metacharacter.
  sed -e "s/__WEB_HOST__/$WEB_HOST/g" -e "s/__API_HOST__/$API_HOST/g" \
    -e "s/__APP_PORT__/$APP_PORT/g" \
    "$CADDY_TEMPLATE" > "$CADDY_SRC" || return 1

  if grep -q '__[A-Z_]*__' "$CADDY_SRC"; then
    echo "Unrendered placeholder left in the Caddy site file." >&2
    return 1
  fi
}

update_caddy() {
  render_caddy || return 1

  # /etc/caddy/sites/otto is group-writable for otto_agent, so the first deploy
  # creates the file itself; the main Caddyfile already imports sites/otto/*.caddy.
  if [ -f "$CADDY_DEST" ] && cmp -s "$CADDY_SRC" "$CADDY_DEST"; then
    echo "Caddy config unchanged."
    return 0
  fi

  if [ -f "$CADDY_DEST" ]; then
    local backup
    backup="$(mktemp)" || return 1
    # Only arm restore_caddy once the backup is complete; restoring a partial
    # copy would be worse than leaving the untouched live file alone.
    cp "$CADDY_DEST" "$backup" || { rm -f "$backup"; return 1; }
    CADDY_BACKUP="$backup"
  fi

  CADDY_CHANGED=1
  cp "$CADDY_SRC" "$CADDY_DEST" || return 1
  # mktemp made the source 0600; caddy runs as its own user and must read it.
  chmod 644 "$CADDY_DEST" || return 1
  echo "Caddy config updated."

  reload_caddy
}

restore_caddy() {
  [ -n "$CADDY_CHANGED" ] || return 0
  if [ -n "$CADDY_BACKUP" ]; then
    echo "Restoring the previous Caddy config." >&2
    cp "$CADDY_BACKUP" "$CADDY_DEST"
  else
    echo "Removing the Caddy config this deploy created." >&2
    rm -f "$CADDY_DEST"
  fi
  reload_caddy || echo "Caddy reload failed while restoring - manual action needed." >&2
}

rollback_release() {
  if [ -z "$PREVIOUS_RELEASE" ]; then
    # First deploy: nothing to go back to. Stop the new release instead of
    # leaving a broken service restart-looping, and disable it so the next
    # boot does not start it again.
    echo "No previous release to roll back to; stopping and disabling $SERVICE_NAME." >&2
    systemctl --user disable --now "$SERVICE_NAME" >/dev/null 2>&1 || true
    return
  fi

  ln -sfn "$PREVIOUS_RELEASE" "$CURRENT_LINK"
  echo "Current version link updated to previous version."

  systemctl --user restart "$SERVICE_NAME"
  echo "Service restarted."

  if check_health; then
    echo "Rollback successful. Live version $PREVIOUS_RELEASE"
  else
    echo "Rollback failed for release $PREVIOUS_RELEASE - manual action needed." >&2
  fi
}

prune_releases() {
  # Both sides go through readlink -f so the trailing slash from 'ls -dt */'
  # does not break the comparison.
  local current_target dir
  current_target="$(readlink -f "$CURRENT_LINK")"

  # Release dirs are 40-hex SHAs (checked above), so parsing ls is safe here
  # and gives the newest-first order find cannot.
  # shellcheck disable=SC2012
  ls -dt "$RELEASES_DIR"/*/ | tail -n +$((KEEP_RELEASES + 1)) | while read -r dir; do
    dir="$(readlink -f "$dir")"

    # A rollback can leave an older release live; never prune it.
    if [ "$dir" = "$current_target" ]; then
      echo "Skipping live release $dir"
      continue
    fi

    rm -rf "$dir"
    echo "Pruned old release $dir"
  done
}

# Copies the release's user units into place; reloads systemd only on change.
# Units only reference the stable 'current' path, so a rollback keeps working
# with the newer unit files.
install_units() {
  local unit changed=""
  mkdir -p "$UNIT_DIR"
  for unit in "${USER_UNITS[@]}"; do
    local src="$RELEASE_DIR/deploy/systemd/$unit"
    [ -f "$src" ] || { echo "Unit missing from the release: $src" >&2; return 1; }
    if ! cmp -s "$src" "$UNIT_DIR/$unit"; then
      install -m 644 "$src" "$UNIT_DIR/$unit"
      echo "Installed $unit"
      changed=1
    fi
  done
  if [ -n "$changed" ]; then
    systemctl --user daemon-reload
  fi
  systemctl --user enable "$SERVICE_NAME" >/dev/null
}

# install_units enables the service before the backup and the migrations run.
# If a first deploy stops there, nothing is running yet; disable the unit so
# the next boot does not start a release that was never checked.
disable_if_first_deploy() {
  if [ -z "$PREVIOUS_RELEASE" ]; then
    systemctl --user disable "$SERVICE_NAME" >/dev/null 2>&1 || true
  fi
}

# Runs the release's migration job with exactly the service's environment
# files, through systemd so the .env is parsed the same way as for the app.
run_migrations() {
  systemd-run --user --wait --pipe --quiet --collect \
    --unit="consultancy-migrate-${RELEASE_SHA:0:12}" \
    -p WorkingDirectory="$RELEASE_DIR" \
    -p EnvironmentFile="$SHARED_DIR/.env" \
    -p EnvironmentFile="$INFRA_ENV" \
    -p Environment="PATH=$PATH" \
    -- "$(command -v node)" "$RELEASE_DIR/dist/jobs/migrate.js"
}

# Inserts the default website content that is not there yet (AKK-455). Same
# environment as the migrations. Insert-only, so it never changes a row an
# admin has edited.
run_content_seed() {
  systemd-run --user --wait --pipe --quiet --collect \
    --unit="consultancy-seed-content-${RELEASE_SHA:0:12}" \
    -p WorkingDirectory="$RELEASE_DIR" \
    -p EnvironmentFile="$SHARED_DIR/.env" \
    -p EnvironmentFile="$INFRA_ENV" \
    -p Environment="PATH=$PATH" \
    -- "$(command -v node)" "$RELEASE_DIR/dist/jobs/seed-site-content.js"
}

# --- checks -----------------------------------------------------------------

# One deploy at a time, even outside the workflow's concurrency group.
mkdir -p "$APP_ROOT"
exec 9>"$APP_ROOT/.lock"
if ! flock -n 9; then
  echo "Another deploy holds $APP_ROOT/.lock." >&2
  exit 1
fi

# Read the live target before the flip; rollback has no other way back.
if [ -L "$CURRENT_LINK" ]; then
  PREVIOUS_RELEASE="$(readlink -f "$CURRENT_LINK")"
  echo "Previous release found. PREVIOUS_RELEASE=$PREVIOUS_RELEASE"
else
  echo "No previous release available."
fi

if [ ! -d "$RELEASE_DIR" ]; then
  echo "Release directory $RELEASE_DIR not found." >&2
  exit 1
fi

if [ ! -f "$SHARED_DIR/.env" ]; then
  echo ".env file not found in $SHARED_DIR" >&2
  exit 1
fi

# The port the backend listens on, read as data (not sourced) from the same
# .env the service loads; the app's own default is 3001 (src/config/env.ts).
# Quotes and a trailing CR are stripped the way systemd's EnvironmentFile does.
APP_PORT="$(sed -n 's/^APP_PORT=//p' "$SHARED_DIR/.env" | tail -n 1 | tr -d "\"'\r ")"
APP_PORT="${APP_PORT:-3001}"
if [[ ! "$APP_PORT" =~ ^[0-9]{4,5}$ ]] || [ "$APP_PORT" -gt 65535 ]; then
  echo "APP_PORT in $SHARED_DIR/.env is not a port number >= 1024." >&2
  exit 1
fi
HEALTH_URL="http://127.0.0.1:$APP_PORT/health"
echo "Backend port: $APP_PORT"

# Everything below needs the database stack from deploy/infra/install.sh.
if [ ! -s "$INFRA_ENV" ]; then
  echo "$INFRA_ENV not found: run deploy/infra/install.sh first." >&2
  exit 1
fi

for container in "${INFRA_CONTAINERS[@]}"; do
  state="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null || true)"
  if [ "$state" != "healthy" ]; then
    echo "$container is not healthy (state: '${state:-missing}')." >&2
    exit 1
  fi
done

if ! systemctl --user cat "$BACKUP_SERVICE" >/dev/null 2>&1; then
  echo "$BACKUP_SERVICE is not installed: run deploy/infra/install.sh first." >&2
  exit 1
fi

if [ ! -f "$RELEASE_DIR/dist/jobs/migrate.js" ] || [ ! -f "$RELEASE_DIR/src/db/migrations/meta/_journal.json" ]; then
  echo "The release lacks the migration job or the migration files." >&2
  exit 1
fi

# --- release ----------------------------------------------------------------

cd "$RELEASE_DIR"
# Redeploying the live SHA: npm ci would first delete the node_modules the
# running process loads from. Same SHA means same lockfile, so keep them.
if [ "$(readlink -f "$RELEASE_DIR")" = "$PREVIOUS_RELEASE" ] && [ -d node_modules ]; then
  echo "Release $RELEASE_SHA is already live; keeping its node_modules (no npm ci)."
else
  npm ci --omit=dev
fi

install_units

# The database changes before the code flips, and is never rolled back
# automatically: a fresh dump first, so a human can restore it if needed.
# The backup also copies the dump to S3; either failure stops the deploy here.
echo "Backing up the database before migrating."
if ! systemctl --user start "$BACKUP_SERVICE"; then
  echo "Pre-migration backup failed; nothing was migrated and the live release is unchanged." >&2
  echo "See: journalctl --user -u $BACKUP_SERVICE -n 50" >&2
  disable_if_first_deploy
  exit 1
fi

echo "Running database migrations."
if ! run_migrations; then
  echo "Migration failed or was refused; the live release is unchanged." >&2
  disable_if_first_deploy
  exit 1
fi

# Not fatal: the app runs without seeded content (admins can still create every
# page), and the seed writes nothing when it fails (one transaction).
if [ -f "$RELEASE_DIR/dist/jobs/seed-site-content.js" ]; then
  echo "Seeding missing website content."
  if ! run_content_seed; then
    echo "WARNING: website content seed failed; continuing. Re-run: node dist/jobs/seed-site-content.js" >&2
  fi
fi

ln -sfn "$RELEASE_DIR" "$CURRENT_LINK"
echo "Current version link updated."

systemctl --user restart "$SERVICE_NAME"
echo "Service restarted."

if ! check_health; then
  rollback_release
  exit 1
fi

# --- proxy ------------------------------------------------------------------
# Only now: a Caddy pointing at an app that never came up would serve 502s.

if ! update_caddy; then
  restore_caddy
  rollback_release
  exit 1
fi

if ! check_public_health; then
  restore_caddy
  rollback_release
  exit 1
fi

# --- timers -----------------------------------------------------------------
# Enabled only once a release that contains the check is live and healthy.
systemctl --user enable --now "$DEADLETTER_TIMER" >/dev/null
echo "Dead-letter check timer enabled."

prune_releases
echo "Deployment successful."
