#!/usr/bin/env bash
#
# Tests for deploy/host/cmp-health and deploy/health-snapshot.sh (AKK-543, F5;
# fix-plan §1 tests 1-2 at repository level): the operator key prints only
# status lines in the fixed schema, whatever the client asks for and whatever
# an installation writes into its status file. systemctl and curl are fakes.
#
#   bash deploy/host/test/cmp-health.test.sh
set -euo pipefail

HEALTH="$(cd "$(dirname "$0")/.." && pwd)/cmp-health"
SNAPSHOT="$(cd "$(dirname "$0")/../.." && pwd)/health-snapshot.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  FAILS=$((FAILS + 1))
}

ROOT="$WORK/root"
mkdir -p "$ROOT/etc/cmp/installations" "$ROOT/var/lib/cmp-health/pilot" "$ROOT/var/lib/cmp-health/prod" "$WORK/bin"
for i in pilot prod; do
  printf 'CMP_USER=cmp_%s\nAPP_PORT=3002\n' "$i" > "$ROOT/etc/cmp/installations/$i.conf"
done

run_health() {
  SSH_ORIGINAL_COMMAND="${1:-}" CMP_HEALTH_TEST_ROOT="$ROOT" bash "$HEALTH"
}

GOOD_PILOT='{"schema":1,"installation":"pilot","generated_at":"2026-12-06T12:00:00Z","release_sha":"0123456789abcdef0123456789abcdef01234567","backend":{"active_state":"active","health_http":200,"deadletter_check_failed":false},"deadletter_alerts_24h":0,"storage_state":"ok","storage_alerts_24h":0,"last_backup":{"at":"2026-12-06T03:31:02Z","size_bytes":123456,"s3_readback":"ok"},"local_dumps":14,"disk_used_pct":41}'
GOOD_PROD='{"schema":1,"installation":"prod","generated_at":"2026-12-06T12:00:00Z","release_sha":null,"backend":{"active_state":"failed","health_http":0,"deadletter_check_failed":true},"deadletter_alerts_24h":3,"storage_state":"revoked","storage_alerts_24h":2,"last_backup":{"at":null,"size_bytes":0,"s3_readback":"unknown"},"local_dumps":0,"disk_used_pct":7}'
put() { printf '%s\n' "$2" > "$ROOT/var/lib/cmp-health/$1/status.json"; }

# --- 1. valid lines are printed, nothing else -------------------------------------
put pilot "$GOOD_PILOT"
put prod "$GOOD_PROD"
out="$(run_health)"
if [ "$out" = "$(printf '%s\n%s' "$GOOD_PILOT" "$GOOD_PROD")" ]; then
  pass "valid status files of both installations are printed as they are"
else
  fail "valid status: got '$out'"
fi

# --- 2. the client's command is ignored ------------------------------------------------
for cmd in bash "cat /home/cmp_prod/apps/consultancy-infra/app.env" "release pilot backend x y z" "; id"; do
  if [ "$(run_health "$cmd")" = "$out" ]; then
    pass "command '$cmd' is ignored: same status output"
  else
    fail "command '$cmd' changed the output"
  fi
done

# --- 3. anything outside the schema is not printed ---------------------------------------
check_invalid() { # check_invalid <name> <content>
  put pilot "$2"
  local got
  got="$(run_health | sed -n 1p)"
  if [ "$got" = '{"schema":1,"installation":"pilot","error":"invalid"}' ]; then
    pass "$1: replaced by the fixed error line"
  else
    fail "$1: printed '$got'"
  fi
}
check_invalid "extra key with an e-mail" "${GOOD_PILOT%\}},\"email\":\"anna@example.com\"}"
check_invalid "env content" "DATABASE_URL=postgresql://consultancy:secret@127.0.0.1:15432/consultancy"
check_invalid "log line" '[03:30:01] dumping consultancy'
check_invalid "SQL" "SELECT * FROM users;"
check_invalid "name in active_state" "${GOOD_PILOT/\"active_state\":\"active\"/\"active_state\":\"Anna Schmidt\"}"
check_invalid "text in a number field" "${GOOD_PILOT/\"local_dumps\":14/\"local_dumps\":\"x\"}"
check_invalid "other installation's name" "${GOOD_PILOT/\"installation\":\"pilot\"/\"installation\":\"prod\"}"
check_invalid "health_http with a leading zero" "${GOOD_PILOT/\"health_http\":200/\"health_http\":000}"
check_invalid "free text in storage_state" "${GOOD_PILOT/\"storage_state\":\"ok\"/\"storage_state\":\"arn:aws:iam::1:role/x\"}"
check_invalid "empty file" ""
check_invalid "over-long line" "$GOOD_PILOT$(head -c 2000 /dev/zero | tr '\0' ' ')"

# Only the first line is ever considered.
put pilot "$(printf '%s\n%s' "$GOOD_PILOT" "SECRET=leak")"
if grep -q leak <<< "$(run_health)"; then
  fail "a second line in the status file was printed"
else
  pass "a second line in the status file is never printed"
fi

# --- 4. missing file and symlink ----------------------------------------------------------
rm -f "$ROOT/var/lib/cmp-health/pilot/status.json"
if [ "$(run_health | sed -n 1p)" = '{"schema":1,"installation":"pilot","error":"missing"}' ]; then
  pass "missing status file: fixed 'missing' line"
else
  fail "missing status file"
fi
printf 'SECRET=x\n' > "$WORK/secret"
ln -s "$WORK/secret" "$ROOT/var/lib/cmp-health/pilot/status.json"
if [ "$(run_health | sed -n 1p)" = '{"schema":1,"installation":"pilot","error":"missing"}' ]; then
  pass "status file that is a symlink: not followed"
else
  fail "symlinked status file was followed"
fi
rm -f "$ROOT/var/lib/cmp-health/pilot/status.json"

# --- 5. health-snapshot.sh writes a line that passes the schema ------------------------------
cat > "$WORK/bin/systemctl" << 'FAKE'
#!/usr/bin/env bash
# fake: systemctl --user show -p X --value unit | is-failed --quiet unit
case "$*" in
  *"show -p ActiveState"*) echo active ;;
  *"show -p ExecMainStartTimestampMonotonic"*) echo 12345 ;;
  *"show -p Result"*) echo success ;;
  *"is-failed"*) exit 1 ;;
esac
FAKE
cat > "$WORK/bin/curl" << 'FAKE'
#!/usr/bin/env bash
case "$*" in
  *"/health/storage"*) printf '{"mode":"firm","state":"revoked","reason":"assume_denied","since":"x","revokedSince":"x","alert":false}' ;;
  *) printf 200 ;;
esac
FAKE
chmod +x "$WORK/bin/systemctl" "$WORK/bin/curl"
H="$WORK/home"
SHA="89abcdef0123456789abcdef0123456789abcdef"
mkdir -p "$H/apps/consultancy-backend/releases/$SHA" "$H/backups/consultancy" "$H/.local/state/consultancy"
ln -s "$H/apps/consultancy-backend/releases/$SHA" "$H/apps/consultancy-backend/current"
head -c 4096 /dev/zero > "$H/backups/consultancy/consultancy-2026-12-06T03-30-00Z.dump"
head -c 10 /dev/zero > "$H/backups/consultancy/consultancy-2026-12-05T03-30-00Z.dump"
touch -d '2026-12-05 03:30:00' "$H/backups/consultancy/consultancy-2026-12-05T03-30-00Z.dump"
{
  date -u -d '-2 hours' +"%Y-%m-%dT%H:%M:%SZ s3 deletion dead-letter check FAILED (journalctl ...)"
  date -u -d '-3 days' +"%Y-%m-%dT%H:%M:%SZ s3 deletion dead-letter check FAILED (journalctl ...)"
} > "$H/.local/state/consultancy/s3-deadletter-alerts.log"
{
  date -u -d '-1 hour' +"%Y-%m-%dT%H:%M:%SZ firm storage check FAILED, exit 3"
  date -u -d '-30 hours' +"%Y-%m-%dT%H:%M:%SZ firm storage check FAILED, exit 3"
  date -u -d '-5 hours' +"%Y-%m-%dT%H:%M:%SZ firm storage check FAILED, exit 4"
} > "$H/.local/state/consultancy/storage-alerts.log"
# A secret in an env file the snapshot must never read.
mkdir -p "$H/apps/consultancy-infra"
echo "DATABASE_URL=postgresql://consultancy:topsecret@127.0.0.1:15433/consultancy" > "$H/apps/consultancy-infra/app.env"

if HOME="$H" CMP_INSTALLATION=pilot CMP_CONF="$ROOT/etc/cmp/installations/pilot.conf" \
  CMP_HEALTH_DIR="$ROOT/var/lib/cmp-health/pilot" PATH="$WORK/bin:$PATH" bash "$SNAPSHOT"; then
  pass "health-snapshot.sh runs"
else
  fail "health-snapshot.sh failed"
fi
snap="$(cat "$ROOT/var/lib/cmp-health/pilot/status.json")"
echo "     snapshot: $snap"
printed="$(run_health | sed -n 1p)"
if [ "$printed" = "$snap" ]; then
  pass "the snapshot line matches the schema and is printed by cmp-health"
else
  fail "cmp-health did not accept the snapshot: '$printed'"
fi
if grep -q "\"release_sha\":\"$SHA\"" <<< "$snap" && grep -q '"health_http":200' <<< "$snap" &&
  grep -q '"deadletter_alerts_24h":1,' <<< "$snap" && grep -q '"size_bytes":4096,"s3_readback":"ok"' <<< "$snap" &&
  grep -q '"storage_state":"revoked","storage_alerts_24h":2,' <<< "$snap" &&
  grep -q '"local_dumps":2,' <<< "$snap"; then
  pass "snapshot values: release sha, health 200, 1 alert in 24 h, storage revoked with 2 alerts in 24 h, newest dump size, read-back ok, 2 dumps"
else
  fail "snapshot values wrong: $snap"
fi
if grep -q topsecret "$ROOT/var/lib/cmp-health/pilot/status.json"; then
  fail "the snapshot contains env content"
else
  pass "the snapshot contains no env content"
fi
if [ "$(stat -c %a "$ROOT/var/lib/cmp-health/pilot/status.json")" = 644 ]; then
  pass "status.json is mode 644 (readable by cmp_ops, written only by the owner)"
else
  fail "status.json mode is $(stat -c %a "$ROOT/var/lib/cmp-health/pilot/status.json")"
fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all cmp-health tests passed"
