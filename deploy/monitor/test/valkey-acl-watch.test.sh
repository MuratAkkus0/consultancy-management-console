#!/usr/bin/env bash
# shellcheck disable=SC2015  # "A && pass || fail": pass only echoes, so fail never runs after a pass
#
# Tests for deploy/monitor/valkey-acl-watch (AKK-1227, AKK-1240).
# docker and vps-monitor are fakes: docker prints a synthetic ACL LOG in the
# flat format valkey-cli uses when stdout is not a tty, vps-monitor records
# its arguments. No container, no network, no real password.
#
#   bash deploy/monitor/test/valkey-acl-watch.test.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
W="$DIR/valkey-acl-watch"
WORK="$(mktemp -d)"
trap '[ -n "${KEEP:-}" ] || rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1" >&2; FAILS=$((FAILS + 1)); }

mkdir -p "$WORK/bin" "$WORK/fake"
# docker: records argv; prints $FAKE_DIR/<container>.log, fails when missing.
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_DIR/docker.calls"
[ "$1" = exec ] || exit 2
[ -f "$FAKE_DIR/$2.log" ] || { echo "Error: No such container: $2" >&2; exit 1; }
cat "$FAKE_DIR/$2.log"
FAKE
cat > "$WORK/bin/vps-monitor" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_DIR/monitor.calls"
FAKE
chmod +x "$WORK/bin/"*

export PATH="$WORK/bin:$PATH" FAKE_DIR="$WORK/fake"
export VALKEY_ACL_WATCH_INSTANCES="prod=pv demo=dv"
export VALKEY_ACL_WATCH_STATE="$WORK/state"
export VPS_MONITOR_BIN="$WORK/bin/vps-monitor"
# A synthetic secret in the caller's environment must never reach docker argv.
export VALKEY_PASSWORD="SYNTHETIC-NOT-A-PASSWORD-7f3a"

# entry <count> <reason> <object> <user> <addr> <created-ms> <last-updated-ms>
entry() {
  printf '%s\n' count "$1" reason "$2" context toplevel object "$3" username "$4" \
    age-seconds 12.3 client-info "id=7 addr=$5 laddr=172.18.0.2:6379 fd=9 name= age=0" \
    entry-id 0 timestamp-created "$6" timestamp-last-updated "$7"
}
run() { "$W" "$@" > "$WORK/out" 2>&1; }
calls() { cat "$FAKE_DIR/monitor.calls" 2>/dev/null || true; }
reset_calls() { rm -f "$FAKE_DIR/monitor.calls" "$FAKE_DIR/docker.calls"; }

# 1. First run records a baseline, raises nothing.
entry 14 auth HELLO default 172.18.0.1:40000 1766380008000 1766380018000 > "$FAKE_DIR/pv.log"
: > "$FAKE_DIR/dv.log"
run
[ "$(cat "$WORK/state/prod.last")" = 1766380018000 ] && pass "baseline: newest timestamp stored" || fail "baseline prod.last: $(cat "$WORK/state/prod.last" 2>/dev/null)"
[ "$(cat "$WORK/state/demo.last")" = 0 ] && pass "baseline: empty log stored as 0" || fail "baseline demo.last"
grep -q "prod: baseline recorded (1 existing" "$WORK/out" && pass "baseline: message" || fail "baseline message: $(cat "$WORK/out")"
! calls | grep -q '^emit' && pass "baseline: no alert" || fail "baseline emitted: $(calls)"

# 2. Unchanged log: no alert.
reset_calls; run
grep -q "prod: no new ACL LOG entries" "$WORK/out" && pass "unchanged: reported" || fail "unchanged: $(cat "$WORK/out")"
! calls | grep -q '^emit' && pass "unchanged: no alert" || fail "unchanged emitted: $(calls)"

# 3. A new entry (and a repeated old one) raises one WARNING for prod only.
{ entry 2 auth AUTH default 127.0.0.1:50000 1766380100000 1766380123000
  entry 14 auth HELLO default 172.18.0.1:40000 1766380008000 1766380018000; } > "$FAKE_DIR/pv.log"
reset_calls; run
em="$(calls | grep '^emit' || true)"
[ "$(grep -c . <<< "$em")" = 1 ] && pass "new entry: exactly one alert" || fail "new entry alerts: $em"
grep -q '^emit valkey-acl:prod WARNING valkey ACL LOG (pv): 1 new entr(y/ies), 2 failure(s); latest 2025-12-22T05:08:43Z reason=auth cmd=AUTH user=default from=127.0.0.1:50000; forward to Aegis$' <<< "$em" \
  && pass "new entry: alert text" || fail "new entry text: $em"
calls | grep -q '^clear valkey-acl:prod valkey ACL LOG entries recorded$' && pass "new entry: cleared after emit" || fail "no clear after emit: $(calls)"
[ "$(cat "$WORK/state/prod.last")" = 1766380123000 ] && pass "new entry: state advanced" || fail "state: $(cat "$WORK/state/prod.last")"
reset_calls; run
! calls | grep -q '^emit' && pass "new entry: not repeated next round" || fail "repeated: $(calls)"

# 4. An existing entry whose last-updated time moves (count grows) counts as new.
entry 5 auth AUTH default 127.0.0.1:50000 1766380100000 1766380200000 > "$FAKE_DIR/pv.log"
reset_calls; run
calls | grep -q '^emit valkey-acl:prod WARNING .*1 new entr(y/ies), 5 failure(s)' && pass "updated entry: alert" || fail "updated entry: $(calls)"

# 5. Unreadable ACL LOG: WARNING, exit 1, other instance still checked.
rm -f "$FAKE_DIR/dv.log"
reset_calls; rc=0; run || rc=$?
[ "$rc" = 1 ] && pass "read failure: exit 1" || fail "read failure rc=$rc"
calls | grep -q '^emit valkey-acl:demo WARNING valkey-acl-watch: cannot read ACL LOG of dv$' && pass "read failure: alert" || fail "read failure alert: $(calls)"
grep -q "prod: no new ACL LOG entries" "$WORK/out" && pass "read failure: prod still checked" || fail "prod skipped: $(cat "$WORK/out")"
: > "$FAKE_DIR/dv.log"; reset_calls; run
calls | grep -q '^clear valkey-acl:demo ACL LOG of dv readable again$' && pass "read failure: resolved when readable" || fail "no resolve: $(calls)"

# 6. show: prints, changes no state, raises nothing.
entry 1 auth AUTH default 10.0.0.9:1 1766390000000 1766390000000 > "$FAKE_DIR/pv.log"
before="$(cat "$WORK/state/prod.last")"
reset_calls; run show
grep -q 'last=2025-12-22T07:53:20Z .* reason=auth cmd=AUTH user=default from=10.0.0.9:1' "$WORK/out" && pass "show: entry printed" || fail "show: $(cat "$WORK/out")"
[ "$(cat "$WORK/state/prod.last")" = "$before" ] && pass "show: state unchanged" || fail "show changed state"
[ -z "$(calls)" ] && pass "show: no monitor calls" || fail "show called monitor: $(calls)"

# 7. The password is never in docker argv; the container expands it itself.
if grep -q "SYNTHETIC-NOT-A-PASSWORD" "$FAKE_DIR/docker.calls"; then fail "password in argv"; else pass "no password in argv"; fi
# shellcheck disable=SC2016  # literal on purpose: the container must expand it
grep -qF 'REDISCLI_AUTH="$VALKEY_PASSWORD" exec valkey-cli --no-auth-warning ACL LOG 128' "$FAKE_DIR/docker.calls" \
  && pass "REDISCLI_AUTH expanded inside the container" || fail "docker argv: $(cat "$FAKE_DIR/docker.calls")"

# 8. State files are private (umask 077).
[ "$(stat -c %a "$WORK/state/prod.last")" = 600 ] && pass "state file mode 600" || fail "mode $(stat -c %a "$WORK/state/prod.last")"

# 9. Units and drop-ins.
U="$DIR/valkey-acl-watch.timer"
grep -qx 'OnCalendar=\*:0/15' "$U" && grep -qx 'Persistent=true' "$U" && pass "timer: every 15 min, persistent" || fail "timer"
grep -qx 'ExecStart=%h/.local/bin/valkey-acl-watch' "$DIR/valkey-acl-watch.service" && pass "service: ExecStart" || fail "service ExecStart"
grep -qx 'UMask=0077' "$DIR/user-dropins/service.d/50-akk1227-umask.conf" && pass "drop-in: user services 0077" || fail "service.d drop-in"
grep -qx 'UMask=0022' "$DIR/user-dropins/docker.service.d/50-akk1227-umask.conf" && pass "drop-in: dockerd 0022" || fail "docker drop-in"

[ "$FAILS" -eq 0 ] && echo "all valkey-acl-watch tests passed" || { echo "$FAILS failure(s)" >&2; exit 1; }
