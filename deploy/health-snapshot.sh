#!/usr/bin/env bash
#
# Writes /var/lib/cmp-health/<inst>/status.json for the operator status key
# (AKK-543, F5; schema: AKK-530 `fix-plan` §1). Runs as cmp_<inst> from
# cmp-health-snapshot.timer (every 5 minutes), installed by
# deploy/remote-release.sh.
#
# Fixed schema, one line, keys in this order (deploy/host/cmp-health prints a
# line only if it matches exactly):
#   schema, installation, generated_at, release_sha,
#   backend {active_state, health_http, deadletter_check_failed},
#   deadletter_alerts_24h,
#   storage_state (ok|degraded|revoked|unknown), storage_alerts_24h,
#   last_backup {at, size_bytes, s3_readback},
#   local_dumps, disk_used_pct
# Only numbers, booleans, timestamps, a commit sha and fixed words: no env
# content, no log lines, no SQL, no personal data. Reads no env file.
set -euo pipefail
export LC_ALL=C

user="$(id -un)"
INST="${CMP_INSTALLATION:-${user#cmp_}}"
[[ "$INST" =~ ^[a-z][a-z0-9]{0,15}$ ]] || { echo "health-snapshot: bad installation name" >&2; exit 1; }
CONF="${CMP_CONF:-/etc/cmp/installations/$INST.conf}"
OUT_DIR="${CMP_HEALTH_DIR:-/var/lib/cmp-health/$INST}"
BACKEND_ROOT="$HOME/apps/consultancy-backend"
BACKUP_DIR="$HOME/backups/consultancy"
STATE_DIR="$HOME/.local/state/consultancy"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

app_port="$(sed -n 's/^APP_PORT=//p' "$CONF" 2> /dev/null | tail -n 1)"
[[ "$app_port" =~ ^[0-9]{4,5}$ ]] || app_port=""

iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
now="$(date -u +%s)"

# release_sha: the directory 'current' points at, if it is a sha.
release_sha=null
target="$(readlink -f "$BACKEND_ROOT/current" 2> /dev/null || true)"
if [[ "$(basename "${target:-x}")" =~ ^[0-9a-f]{40}$ ]]; then
  release_sha="\"$(basename "$target")\""
fi

active_state="$(systemctl --user show -p ActiveState --value consultancy-backend.service 2> /dev/null || true)"
case "$active_state" in
  active | inactive | failed | activating | deactivating | reloading) ;;
  *) active_state=unknown ;;
esac

# The HTTP status of /health; 0 when there is no answer.
health_http=0
if [ -n "$app_port" ]; then
  health_http="$(curl --silent --output /dev/null --max-time 5 --write-out '%{http_code}' \
    "http://127.0.0.1:$app_port/health" 2> /dev/null || true)"
  [[ "$health_http" =~ ^[1-5][0-9]{2}$ ]] || health_http=0
fi

deadletter_check_failed=false
if systemctl --user is-failed --quiet consultancy-s3-deadletter-check.service 2> /dev/null; then
  deadletter_check_failed=true
fi

# Alert lines start with a UTC timestamp (consultancy-s3-deadletter-alert.service);
# ISO strings compare correctly as text.
since="$(iso $((now - 86400)))"
deadletter_alerts=0
if [ -f "$STATE_DIR/s3-deadletter-alerts.log" ]; then
  deadletter_alerts="$(awk -v since="$since" '$1 >= since' "$STATE_DIR/s3-deadletter-alerts.log" | wc -l | tr -d ' ')"
fi

# /health/storage state: one fixed word, nothing else from the body.
storage_state=unknown
if [ -n "$app_port" ]; then
  body="$(curl --silent --max-time 5 "http://127.0.0.1:$app_port/health/storage" 2> /dev/null | head -c 2048 || true)"
  storage_state="$(printf '%s' "$body" | sed -n 's/.*"state":"\(ok\|degraded\|revoked\)".*/\1/p' | head -n 1)"
  storage_state="${storage_state:-unknown}"
fi
storage_alerts=0
if [ -f "$STATE_DIR/storage-alerts.log" ]; then
  storage_alerts="$(awk -v since="$since" '$1 >= since' "$STATE_DIR/storage-alerts.log" | wc -l | tr -d ' ')"
fi

backup_at=null size_bytes=0 local_dumps=0
newest="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'consultancy-*.dump' -printf '%T@ %s\n' 2> /dev/null | sort -n | tail -n 1)"
if [ -n "$newest" ]; then
  backup_at="\"$(iso "${newest%%.*}")\""
  size_bytes="${newest##* }"
  local_dumps="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'consultancy-*.dump' | wc -l | tr -d ' ')"
fi

# The backup unit succeeds only after the S3 read-back of the dump and the
# ledger copy matched (deploy/infra/consultancy-backup).
s3_readback=unknown
if [ "$(systemctl --user show -p ExecMainStartTimestampMonotonic --value consultancy-backup.service 2> /dev/null || echo 0)" != 0 ]; then
  case "$(systemctl --user show -p Result --value consultancy-backup.service 2> /dev/null || true)" in
    success) s3_readback=ok ;;
    "") ;;
    *) s3_readback=failed ;;
  esac
fi

disk_used_pct="$(df --output=pcent "$HOME" 2> /dev/null | tail -n 1 | tr -dc '0-9')"
disk_used_pct="${disk_used_pct:-0}"

line="$(printf '{"schema":1,"installation":"%s","generated_at":"%s","release_sha":%s,"backend":{"active_state":"%s","health_http":%s,"deadletter_check_failed":%s},"deadletter_alerts_24h":%s,"storage_state":"%s","storage_alerts_24h":%s,"last_backup":{"at":%s,"size_bytes":%s,"s3_readback":"%s"},"local_dumps":%s,"disk_used_pct":%s}' \
  "$INST" "$(iso "$now")" "$release_sha" "$active_state" "$health_http" "$deadletter_check_failed" \
  "$deadletter_alerts" "$storage_state" "$storage_alerts" "$backup_at" "$size_bytes" "$s3_readback" "$local_dumps" "$disk_used_pct")"

tmp="$(mktemp "$OUT_DIR/.status.XXXXXX")"
printf '%s\n' "$line" > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$OUT_DIR/status.json"
