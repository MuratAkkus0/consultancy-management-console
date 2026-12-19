#!/usr/bin/env bash
#
# Tests for deploy/monitor/vps-monitor and vps-restore-test (AKK-1117).
# curl, df, systemctl and docker are fakes on PATH: no network, no container,
# and the disk thresholds are tested by faking df, never by filling the disk.
# Needs GNU coreutils, findutils and util-linux flock (CI: ubuntu-latest).
#
#   bash deploy/monitor/test/vps-monitor.test.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
MON="$DIR/vps-monitor"
RT="$DIR/vps-restore-test"
WORK="$(mktemp -d)"
trap '[ -n "${KEEP:-}" ] || rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1" >&2; FAILS=$((FAILS + 1)); }

# --- fakes -------------------------------------------------------------------
mkdir -p "$WORK/bin" "$WORK/fake"
# HTTP code per URL from $WORK/fake/http (lines "<url> <code>"), default 200.
cat > "$WORK/bin/curl" <<'FAKE'
#!/usr/bin/env bash
url="${*: -1}"
code="$(awk -v u="$url" '$1==u {print $2}' "$FAKE_DIR/http" 2>/dev/null | tail -n 1)"
printf '%s' "${code:-200}"
[ "${code:-200}" != 000 ]
FAKE
cat > "$WORK/bin/df" <<'FAKE'
#!/usr/bin/env bash
pct="$(cat "$FAKE_DIR/disk" 2>/dev/null || echo 50)"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/vda4 131000000 1 1 ${pct}% /"
FAKE
cat > "$WORK/bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
cat "$FAKE_DIR/result" 2>/dev/null || echo success
FAKE
# docker: records calls; pg_restore exit code and query answers from fake dir.
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/docker.calls"
case "$1" in
  inspect) echo "postgres:18.4-alpine3.23" ;;
  run) touch "$FAKE_DIR/container"; echo cid ;;
  rm) rm -f "$FAKE_DIR/container" ;;
  ps) [ -f "$FAKE_DIR/container" ] && echo cid; true ;;
  exec)
    case "$*" in
      *pg_isready*) exit 0 ;;
      *pg_restore*) cat > /dev/null; echo "row data that must not be logged" >&2; exit "$(cat "$FAKE_DIR/restore_rc" 2>/dev/null || echo 0)" ;;
      *information_schema*) cat "$FAKE_DIR/tables" 2>/dev/null || echo 39 ;;
      *__drizzle_migrations*) echo 31 ;;
      *n_live_tup*) echo 1234 ;;
      *) echo ;;
    esac ;;
esac
FAKE
# The fake rm cannot really fail; simulate "not removed" by keeping the marker.
sed -i 's|  rm) rm -f "$FAKE_DIR/container" ;;|  rm) [ -f "$FAKE_DIR/rm-broken" ] \|\| rm -f "$FAKE_DIR/container" ;;|' "$WORK/bin/docker"
chmod +x "$WORK/bin/"*

NOW="$(date -u +%s)"
setup() { # fresh state, healthy world
  rm -rf "$WORK/state" "$WORK/fake" "$WORK/backups"
  mkdir -p "$WORK/state" "$WORK/fake" "$WORK/backups"
  touch -d "@$((NOW - 3 * 3600))" "$WORK/backups/consultancy-x.dump"
  echo "$NOW" > "$WORK/state/restore-ok-prod"
  cat > "$WORK/conf" <<EOF
# test conf
prod https://app.test/ https://api.test/health $WORK/backups consultancy-backup.service consultancy-postgres
demo https://demo.test/ https://demo-api.test/health - - -
EOF
}
run() { # vps-monitor with the fakes
  PATH="$WORK/bin:$PATH" FAKE_DIR="$WORK/fake" VPS_MONITOR_CONF="$WORK/conf" \
    VPS_MONITOR_STATE="$WORK/state" VPS_MONITOR_NOW="${T:-$NOW}" "$MON" "$@"
}
rt() {
  PATH="$WORK/bin:$PATH" FAKE_DIR="$WORK/fake" VPS_MONITOR_CONF="$WORK/conf" \
    VPS_MONITOR_STATE="$WORK/state" VPS_MONITOR_BIN="$MON" VPS_RESTORE_READY_TIMEOUT=2 "$RT" "$@"
}
alerts() { cat "$WORK/state/alerts.log" 2>/dev/null || true; }
expect_line() { # <name> <regex>
  if alerts | grep -Eq "$2"; then pass "$1"; else fail "$1: no line matching '$2' in: $(alerts)"; fi
}
expect_count() { # <name> <n>
  local n; n="$(alerts | grep -c . || true)"
  if [ "$n" -eq "$2" ]; then pass "$1"; else fail "$1: $n lines, want $2: $(alerts)"; fi
}
TS='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z'

# --- healthy -----------------------------------------------------------------
setup
run check; T=$((NOW + 300)) run check
expect_count "healthy state gives no alert line (2 rounds)" 0
[ -z "$(run pending)" ] && pass "pending prints nothing when there is nothing new" || fail "pending not empty"

# --- 2 consecutive failures ------------------------------------------------------
setup
echo "https://api.test/health 502" > "$WORK/fake/http"
run check
expect_count "1 failure of api: no line yet" 0
T=$((NOW + 300)) run check
expect_line "2 consecutive api failures: CRITICAL api-down" "$TS CRITICAL api-down:prod https://api.test/health failed 2 consecutive checks \(last HTTP 502\)$"
T=$((NOW + 600)) run check
expect_count "3rd failure: no repeat inside the repeat window" 1
T=$((NOW + 7 * 3600)) run check
expect_count "still down after 6h: repeated once" 2
echo "https://api.test/health 200" > "$WORK/fake/http"
T=$((NOW + 7 * 3600 + 300)) run check
expect_line "api back: RESOLVED line" "$TS RESOLVED api-down:prod back to normal$"

setup
echo "https://demo.test/ 000" > "$WORK/fake/http"
run check; T=$((NOW + 300)) run check
expect_line "web root down twice: WARNING web-down" "$TS WARNING web-down:demo https://demo.test/ failed 2 consecutive checks \(last HTTP 000\)$"

setup
echo "https://api.test/health 502" > "$WORK/fake/http"
run check
echo "https://api.test/health 200" > "$WORK/fake/http"
T=$((NOW + 300)) run check
echo "https://api.test/health 502" > "$WORK/fake/http"
T=$((NOW + 600)) run check
expect_count "fail, ok, fail: not consecutive, no line" 0

# --- disk: thresholds by override, not by filling the disk --------------------------
setup
echo 79 > "$WORK/fake/disk"; run check
expect_count "disk 79% (default thresholds): no line" 0
echo 80 > "$WORK/fake/disk"; run check
expect_line "disk 80%: WARNING" "$TS WARNING disk:vda4 /dev/vda4 at 80% \(warning >= 80%\)$"
echo 90 > "$WORK/fake/disk"; run check
expect_line "disk 90%: CRITICAL" "$TS CRITICAL disk:vda4 /dev/vda4 at 90% \(critical >= 90%\)$"
setup
echo 41 > "$WORK/fake/disk"
VPS_MONITOR_DISK_WARN=40 VPS_MONITOR_DISK_CRIT=60 run check
expect_line "threshold override (warn 40): WARNING at 41%" "WARNING disk:vda4 /dev/vda4 at 41% \(warning >= 40%\)$"
VPS_MONITOR_DISK_WARN=30 VPS_MONITOR_DISK_CRIT=40 run check
expect_line "threshold override (crit 40): CRITICAL at 41%" "CRITICAL disk:vda4 /dev/vda4 at 41% \(critical >= 40%\)$"

# --- backups ---------------------------------------------------------------------
setup
touch -d "@$((NOW - 27 * 3600))" "$WORK/backups/consultancy-x.dump"
run check
expect_line "dump 27h old: CRITICAL backup-stale" "$TS CRITICAL backup-stale:prod newest dump consultancy-x.dump is 27h old \(limit 26h\)$"
expect_count "stale dump: exactly one line" 1
setup
touch -d "@$((NOW - 25 * 3600))" "$WORK/backups/consultancy-x.dump"
run check
expect_count "dump 25h old: no line" 0
setup
rm -f "$WORK/backups/"*.dump
run check
expect_line "no dump at all: CRITICAL backup-stale" "CRITICAL backup-stale:prod no dump in "
setup
echo exit-code > "$WORK/fake/result"
run check
expect_line "backup unit Result=exit-code: CRITICAL backup-failed" "$TS CRITICAL backup-failed:prod last consultancy-backup.service result: exit-code$"
expect_count "failed backup: exactly one line" 1
setup
rm -f "$WORK/state/restore-ok-prod"
run check
expect_line "no restore test yet: WARNING restore-test-stale" "WARNING restore-test-stale:prod no successful restore test recorded yet$"

# --- pending / ack (what the Relay routine reads) ------------------------------------------
setup
echo 95 > "$WORK/fake/disk"; run check
out="$(run pending)"
end="$(echo "$out" | sed -n 's/^#end //p')"
if echo "$out" | grep -q "CRITICAL disk:vda4" && [ "$end" = "$(stat -c %s "$WORK/state/alerts.log")" ]; then pass "pending shows new lines and the end offset"; else fail "pending: $out"; fi
run ack "$end" >/dev/null
[ -z "$(run pending)" ] && pass "after ack: pending empty (routine finishes at once)" || fail "pending after ack"
run emit e2e-test:akk-1117 WARNING "injected line"
out="$(run pending)"
if [ "$(echo "$out" | grep -c ' e2e-test:akk-1117 ')" -eq 1 ] && ! echo "$out" | grep -q disk:vda4; then pass "only lines after the ack are pending"; else fail "pending after new line: $out"; fi
run check
if [ "$(run pending | grep -c ' e2e-test:akk-1117 ')" -eq 1 ] && ! alerts | grep -q "RESOLVED e2e-test"; then pass "check does not resolve keys raised with emit"; else fail "check resolved an emitted key: $(alerts)"; fi
run clear e2e-test:akk-1117
expect_line "clear resolves an emitted key" "$TS RESOLVED e2e-test:akk-1117 back to normal$"
if run ack 999999 2>/dev/null; then fail "ack beyond file size accepted"; else pass "ack beyond file size refused"; fi
if run emit 'bad key' WARNING x 2>/dev/null; then fail "bad key accepted"; else pass "emit refuses a malformed key"; fi
# rotation only once everything is acked
setup
for i in 1 2 3; do run emit "e2e-test:n$i" WARNING "line $i"; done
end="$(run pending | sed -n 's/^#end //p')"
VPS_MONITOR_ROTATE_BYTES=10 run ack "$end" >/dev/null
if [ -f "$WORK/state/alerts.log.1" ] && [ ! -f "$WORK/state/alerts.log" ] && [ -z "$(run pending)" ]; then pass "fully acked file rotates, nothing pending"; else fail "rotation"; fi

# --- restore test ----------------------------------------------------------------
setup
rm -f "$WORK/state/restore-ok-prod"
out="$(rt 2>&1)" && rc=0 || rc=$?
if [ "$rc" -eq 0 ] && echo "$out" | grep -q "prod: RESULT pass" && [ -s "$WORK/state/restore-ok-prod" ]; then pass "restore test pass records success"; else fail "restore pass: rc=$rc $out"; fi
grep -q -- "--network none" "$WORK/fake/docker.calls" && grep -q "POSTGRES_HOST_AUTH_METHOD=trust" "$WORK/fake/docker.calls" && pass "throwaway container: no network, no password" || fail "docker run flags"
grep -q "^rm -f -v vps-restore-test-prod-" "$WORK/fake/docker.calls" && [ ! -f "$WORK/fake/container" ] && pass "throwaway container removed" || fail "teardown"
if grep -qi "password\|row data" <<<"$out"; then fail "restore log leaks: $out"; else pass "restore log holds no pg_restore output or credentials"; fi
expect_count "restore pass: no alert line" 0

setup
echo 1 > "$WORK/fake/restore_rc"
out="$(rt 2>&1)" && rc=0 || rc=$?
[ "$rc" -ne 0 ] && pass "pg_restore failure: exit non-zero" || fail "restore fail rc"
expect_line "pg_restore failure: CRITICAL restore-test" "$TS CRITICAL restore-test:prod restore test: pg_restore of consultancy-x.dump failed \(exit 1\)$"
[ ! -f "$WORK/fake/container" ] && pass "container removed after a failed restore too" || fail "no teardown after failure"
if grep -q "row data" <<<"$out$(alerts)"; then fail "pg_restore stderr leaked"; else pass "pg_restore stderr not logged"; fi
rm -f "$WORK/fake/restore_rc"
rt >/dev/null 2>&1
expect_line "next passing test: RESOLVED restore-test" "$TS RESOLVED restore-test:prod restore test passed$"
run check
if alerts | grep -q "RESOLVED restore-test:prod" && [ "$(alerts | grep -c 'restore-test:prod')" -eq 2 ]; then pass "check does not touch restore-test keys"; else fail "check vs restore keys: $(alerts)"; fi

setup
echo 0 > "$WORK/fake/tables"
rt >/dev/null 2>&1 || true
expect_line "empty restore: CRITICAL" "CRITICAL restore-test:prod restore test: consultancy-x.dump restored but empty"

setup
touch "$WORK/fake/rm-broken"
rt >/dev/null 2>&1 || true
expect_line "container not removed: CRITICAL" "CRITICAL restore-test:prod restore test: throwaway container vps-restore-test-prod-[0-9]+ was not removed"

echo
if [ "$FAILS" -eq 0 ]; then echo "all vps-monitor tests passed"; else echo "$FAILS vps-monitor test(s) failed" >&2; exit 1; fi
