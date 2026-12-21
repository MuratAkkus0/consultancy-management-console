#!/usr/bin/env bash
#
# Tests for deploy/monitor/paperclip-stall-check (AKK-1174). The real
# vps-monitor is the alert sink (temp state); curl is a fake; the notify hook
# records its calls. Times are fixed, so no test depends on the clock.
#
#   bash deploy/monitor/test/paperclip-stall-check.test.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
CHK="$DIR/paperclip-stall-check"
WORK="$(mktemp -d)"
trap '[ -n "${KEEP:-}" ] || rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1" >&2; FAILS=$((FAILS + 1)); }

mkdir -p "$WORK/bin"
ln -s "$DIR/vps-monitor" "$WORK/bin/vps-monitor"
# curl: HTTP code from $FAKE_DIR/code (default 200), body from $FAKE_DIR/body;
# every argument is recorded so the test can check the token never is one.
cat > "$WORK/bin/curl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$@" >> "$FAKE_DIR/curl.args"
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H) [ "${2#@}" != "$2" ] && cp "${2#@}" "$FAKE_DIR/curl.hdr"; shift 2 ;;
    *) shift ;;
  esac
done
code="$(cat "$FAKE_DIR/code" 2>/dev/null || echo 200)"
[ -n "$out" ] && cp "$FAKE_DIR/body" "$out" 2>/dev/null
printf '%s' "$code"
FAKE
chmod +x "$WORK/bin/curl"

# Mon 2026-12-28 11:00:00Z = 12:00 Berlin (day); 22:30Z = 23:30 Berlin (quiet).
DAY=1798455600
NIGHT=$((DAY + 11 * 3600 + 1800))
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%S.000Z; }

# runs <now> <spec>...   spec = status:created_min_ago:started_min_ago[:retry_min_from_now]
runs() {
  local now="$1"; shift
  local out="[" sep="" s st c a r
  for s in "$@"; do
    IFS=: read -r st c a r <<< "$s"
    out+="$sep{\"id\":\"r$RANDOM\",\"status\":\"$st\",\"createdAt\":\"$(iso $((now - c * 60)))\""
    if [ "$a" = "-" ]; then out+=",\"startedAt\":null"; else out+=",\"startedAt\":\"$(iso $((now - a * 60)))\""; fi
    if [ -n "${r:-}" ]; then out+=",\"scheduledRetryAt\":\"$(iso $((now + r * 60)))\""; else out+=",\"scheduledRetryAt\":null"; fi
    out+="}"; sep=","
  done
  echo "$out]" > "$WORK/runs.json"
}

setup() {
  rm -rf "$WORK/conf" "$WORK/state" "$WORK/mon" "$WORK/fake"
  mkdir -p "$WORK/conf" "$WORK/state" "$WORK/mon" "$WORK/fake"
  chmod 700 "$WORK/conf"
  cat > "$WORK/conf/notify" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$WORK/fake/notify.log"
EOF
  chmod +x "$WORK/conf/notify"
}
chk() { # <now> [args...]
  local now="$1"; shift
  env PATH="$WORK/bin:$PATH" FAKE_DIR="$WORK/fake" PCSC_CONFDIR="$WORK/conf" PCSC_STATE="$WORK/state" \
    VPS_MONITOR_STATE="$WORK/mon" VPS_MONITOR_NOW="$now" "$CHK" --now "$now" "$@"
}
alerts() { cat "$WORK/mon/alerts.log" 2>/dev/null || true; }
notes() { cat "$WORK/fake/notify.log" 2>/dev/null || true; }
has() { # <name> <text> <regex>
  if grep -Eq "$3" <<< "$2"; then pass "$1"; else fail "$1: no match for '$3' in: $2"; fi
}
hasnt() {
  if grep -Eq "$3" <<< "$2"; then fail "$1: unexpected '$3' in: $2"; else pass "$1"; fi
}

# --- 1. dry run against a simulated AKK-1173 stall --------------------------------
setup
# one run queued 90 min, one queued 5 min, last start 3 h ago
runs "$DAY" "queued:90:-" "queued:5:-" "succeeded:200:180"
out="$(chk "$DAY" --input "$WORK/runs.json" --dry-run)"
while IFS= read -r line; do printf '     | %s\n' "$line"; done <<< "$out"
has "dry run: verdict line" "$out" "queued=2 oldest_queued_min=90 newest_start_min=180 quiet_hours=0"
has "dry run: queued rule fires" "$out" "WOULD RAISE CRITICAL paperclip-stall:queued 2 Paperclip runs queued, oldest waiting 90 min"
has "dry run: no-start rule fires" "$out" "WOULD RAISE WARNING paperclip-stall:no-start"
if [ -z "$(alerts)" ] && [ -z "$(notes)" ] && [ -z "$(ls -A "$WORK/state")" ]; then pass "dry run: no state, no alert, no notify"; else fail "dry run wrote something"; fi

# --- 2. same stall for real: alert file + notify hook ------------------------------
chk "$DAY" --input "$WORK/runs.json"
has "stall: CRITICAL in alerts.log" "$(alerts)" "CRITICAL paperclip-stall:queued 2 Paperclip runs queued, oldest waiting 90 min"
has "stall: WARNING no-start in alerts.log" "$(alerts)" "WARNING paperclip-stall:no-start no Paperclip run started for 180 min"
has "stall: notify CRITICAL" "$(notes)" "^CRITICAL paperclip-stall:queued "
has "stall: notify WARNING" "$(notes)" "^WARNING paperclip-stall:no-start "

# repeat 15 min later: still stalled, no duplicate notify / alert line
runs "$((DAY + 900))" "queued:105:-" "queued:20:-" "succeeded:215:195"
chk "$((DAY + 900))" --input "$WORK/runs.json"
if [ "$(notes | wc -l)" -eq 2 ] && [ "$(alerts | wc -l)" -eq 2 ]; then pass "repeat: no duplicate within 6 h"; else fail "repeat: $(notes) // $(alerts)"; fi

# dispatcher recovers: everything resolves once
runs "$((DAY + 1800))" "running:121:1" "succeeded:200:3"
chk "$((DAY + 1800))" --input "$WORK/runs.json"
has "recover: RESOLVED queued" "$(alerts)" "RESOLVED paperclip-stall:queued"
has "recover: RESOLVED no-start" "$(alerts)" "RESOLVED paperclip-stall:no-start"
has "recover: notify RESOLVED" "$(notes)" "^RESOLVED paperclip-stall:queued"
chk "$((DAY + 2700))" --input "$WORK/runs.json"
if [ "$(notes | grep -c RESOLVED)" -eq 2 ]; then pass "recover: resolved only once"; else fail "recover: $(notes)"; fi

# --- 3. thresholds and retries ------------------------------------------------------
setup
runs "$DAY" "queued:60:-" "succeeded:30:20"
out="$(chk "$DAY" --input "$WORK/runs.json" --dry-run)"
hasnt "exactly 60 min queued: no alert" "$out" "WOULD RAISE"
runs "$DAY" "queued:300:-:30" "queued:300:-:-30" "succeeded:30:20"
out="$(chk "$DAY" --input "$WORK/runs.json" --dry-run)"
has "retry: future retry ignored, past retry counted from its retry time" "$out" "queued=1 oldest_queued_min=30 "
hasnt "retry: no alert" "$out" "WOULD RAISE"
echo "[]" > "$WORK/runs.json"
out="$(chk "$DAY" --input "$WORK/runs.json" --dry-run)"
has "no runs at all (day): no-start fires" "$out" "WOULD RAISE WARNING paperclip-stall:no-start no Paperclip run has a start time in the last 1000 runs"
hasnt "no runs at all: no '(none ...) min' message" "$out" "\(none"

# --- 3b. broken answers (B1, N1): counted as api failures, never a crash --------------
for body in '<html>proxy error</html>' '{"error":"boom"}' '{"runs":"x"}' '[1,2]' '[{"status":"queued","createdAt":"nope"}]' ''; do
  printf '%s' "$body" > "$WORK/runs.json"
  rc=0; out="$(chk "$DAY" --input "$WORK/runs.json" --dry-run 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ] && grep -q "WOULD COUNT api failure" <<< "$out" && ! grep -q "WOULD RAISE\|Traceback" <<< "$out"; then
    pass "broken answer '$body': counted as api failure, exit 0"
  else
    fail "broken answer '$body': rc=$rc out=$out"
  fi
done
printf '%s' '{"items":[]}' > "$WORK/runs.json"
out="$(chk "$DAY" --input "$WORK/runs.json" --dry-run)"
has "object with items list is accepted" "$out" "queued=0 "

# --- 4. quiet hours ---------------------------------------------------------------------
runs "$NIGHT" "succeeded:200:180"
out="$(chk "$NIGHT" --input "$WORK/runs.json" --dry-run)"
has "night: quiet hours detected" "$out" "quiet_hours=1"
hasnt "night: no-start rule silent" "$out" "WOULD RAISE"
runs "$NIGHT" "queued:90:-" "succeeded:200:180"
out="$(chk "$NIGHT" --input "$WORK/runs.json" --dry-run)"
has "night: queued rule still fires" "$out" "WOULD RAISE CRITICAL paperclip-stall:queued"
out="$(chk "$((DAY - 6 * 3600 - 1))" --input "$WORK/runs.json" --dry-run)" # 05:59:59 Berlin
has "05:59 Berlin is quiet" "$out" "quiet_hours=1"
out="$(chk "$((DAY + 10 * 3600 - 1))" --input "$WORK/runs.json" --dry-run)" # 21:59:59 Berlin
has "21:59 Berlin is not quiet" "$out" "quiet_hours=0"
out="$(chk "$((DAY + 10 * 3600))" --input "$WORK/runs.json" --dry-run)" # 22:00 Berlin
has "22:00 Berlin is quiet" "$out" "quiet_hours=1"
out="$(chk "$((DAY - 6 * 3600))" --input "$WORK/runs.json" --dry-run)" # 06:00 Berlin
has "06:00 Berlin is not quiet" "$out" "quiet_hours=0"

# --- 5. live mode (fake curl) -------------------------------------------------------
setup
rc=0; chk "$DAY" 2>/dev/null || rc=$?
if [ "$rc" -eq 3 ]; then pass "no token: exit 3 (not configured)"; else fail "no token: rc=$rc"; fi
printf 'tok-SECRET-123\n' > "$WORK/conf/token"; chmod 644 "$WORK/conf/token"
rc=0; chk "$DAY" 2>/dev/null || rc=$?
if [ "$rc" -eq 3 ]; then pass "token mode 644: refused"; else fail "token 644: rc=$rc"; fi
chmod 600 "$WORK/conf/token"
runs "$DAY" "queued:90:-" "succeeded:200:10"
cp "$WORK/runs.json" "$WORK/fake/body"
chk "$DAY"
has "live: queued alert raised" "$(alerts)" "CRITICAL paperclip-stall:queued"
has "live: bearer header sent" "$(cat "$WORK/fake/curl.hdr")" "^Authorization: Bearer tok-SECRET-123$"
hasnt "live: token never in curl argv" "$(cat "$WORK/fake/curl.args")" "SECRET"
has "live: read-only heartbeat-runs URL" "$(cat "$WORK/fake/curl.args")" "/api/companies/[0-9a-f-]+/heartbeat-runs\?limit=1000&summary=true$"
echo 401 > "$WORK/fake/code"
chk "$DAY"
hasnt "api: one failure is not an alert" "$(alerts)" "paperclip-stall:api"
chk "$DAY"
has "api: two failures raise WARNING" "$(alerts)" "WARNING paperclip-stall:api .*last: HTTP 401"
echo 200 > "$WORK/fake/code"
chk "$DAY"
has "api: recovery resolves" "$(alerts)" "RESOLVED paperclip-stall:api"
# B1: HTTP 200 with a non-JSON body must count, not reset the counter.
setup
printf 'tok-SECRET-123\n' > "$WORK/conf/token"; chmod 600 "$WORK/conf/token"
printf '<html>Bad Gateway</html>' > "$WORK/fake/body"
rc=0; chk "$DAY" 2>"$WORK/err" || rc=$?
if [ "$rc" -eq 0 ]; then pass "non-JSON 200: exit 0"; else fail "non-JSON 200: rc=$rc $(cat "$WORK/err")"; fi
hasnt "non-JSON 200: one failure is not an alert" "$(alerts)" "paperclip-stall:api"
has "non-JSON 200: counter is 1" "$(cat "$WORK/state/api-fails")" "^1$"
hasnt "non-JSON 200: no no-start alert from an empty read" "$(alerts)" "paperclip-stall:no-start"
chk "$DAY"
has "non-JSON 200: two in a row raise WARNING" "$(alerts)" "WARNING paperclip-stall:api .*last: unparseable response"
has "non-JSON 200: notify WARNING" "$(notes)" "^WARNING paperclip-stall:api "
printf '{"error":"Unauthorized"}' > "$WORK/fake/body"
chk "$DAY"
has "error object 200: still counted (3)" "$(cat "$WORK/state/api-fails")" "^3$"
runs "$DAY" "succeeded:20:10"; cp "$WORK/runs.json" "$WORK/fake/body"
chk "$DAY"
has "valid run list: api resolves" "$(alerts)" "RESOLVED paperclip-stall:api"
if [ ! -e "$WORK/state/api-fails" ]; then pass "valid run list: counter reset"; else fail "counter not reset"; fi
hasnt "alerts.log never holds the token" "$(alerts)$(notes)" "SECRET"

# --- 6. private config dir and hook (AKK-1176 #4/#7) ---------------------------------
chmod 750 "$WORK/conf"
rc=0; chk "$DAY" 2>/dev/null || rc=$?
if [ "$rc" -eq 3 ]; then pass "config dir mode 750: refused"; else fail "conf 750: rc=$rc"; fi
chmod 700 "$WORK/conf"
setup
printf 'tok-SECRET-123\n' > "$WORK/conf/token"; chmod 600 "$WORK/conf/token"
runs "$DAY" "queued:90:-" "succeeded:200:10"
cp "$WORK/runs.json" "$WORK/fake/body"
chmod 722 "$WORK/conf/notify"
err="$(chk "$DAY" 2>&1 >/dev/null || true)"
has "writable hook: refused" "$err" "not private, not run"
if [ -z "$(notes)" ]; then pass "writable hook: not executed"; else fail "writable hook ran: $(notes)"; fi

# --- 7. Brevo e-mail hook (fake curl) -------------------------------------------------
HOOK="$DIR/paperclip-stall-notify-brevo"
setup
hook() { env PATH="$WORK/bin:$PATH" FAKE_DIR="$WORK/fake" PCSC_CONFDIR="$WORK/conf" "$HOOK" "$@"; }
rc=0; hook CRITICAL paperclip-stall:queued "msg" 2>/dev/null || rc=$?
if [ "$rc" -eq 3 ]; then pass "brevo: not configured -> exit 3"; else fail "brevo unconfigured: rc=$rc"; fi
printf 'to=alerts@example.test\nfrom=sender@example.test\n' > "$WORK/conf/brevo.conf"
printf 'xkeysib-BREVOSECRET\n' > "$WORK/conf/brevo-key"
chmod 600 "$WORK/conf/brevo.conf"; chmod 644 "$WORK/conf/brevo-key"
rc=0; hook CRITICAL paperclip-stall:queued "msg" 2>/dev/null || rc=$?
if [ "$rc" -eq 3 ]; then pass "brevo: key mode 644 refused"; else fail "brevo key 644: rc=$rc"; fi
chmod 600 "$WORK/conf/brevo-key"
cat > "$WORK/bin/curl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$@" >> "$FAKE_DIR/curl.args"
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H) [ "${2#@}" != "$2" ] && cp "${2#@}" "$FAKE_DIR/curl.hdr"; shift 2 ;;
    --data-binary) cp "${2#@}" "$FAKE_DIR/curl.body"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$out" ] && echo '{}' > "$out"
cat "$FAKE_DIR/code" 2>/dev/null || printf 201
FAKE
rc=0; hook CRITICAL paperclip-stall:queued "2 Paperclip runs queued, oldest waiting 90 min" || rc=$?
if [ "$rc" -eq 0 ]; then pass "brevo: 201 -> exit 0"; else fail "brevo send: rc=$rc"; fi
has "brevo: api-key header from file" "$(cat "$WORK/fake/curl.hdr")" "^api-key: xkeysib-BREVOSECRET$"
hasnt "brevo: key never in argv" "$(cat "$WORK/fake/curl.args")" "BREVOSECRET"
has "brevo: Brevo endpoint" "$(cat "$WORK/fake/curl.args")" "^https://api.brevo.com/v3/smtp/email$"
body="$(cat "$WORK/fake/curl.body")"
has "brevo: subject" "$body" '"subject": "\[CRITICAL\] Paperclip stall alarm: paperclip-stall:queued"'
has "brevo: recipient from conf" "$body" '"to": \[\{"email": "alerts@example.test"\}\]'
has "brevo: message in body" "$body" "oldest waiting 90 min"
hasnt "brevo: no secret in body" "$body" "SECRET"
echo 401 > "$WORK/fake/code"
rc=0; hook RESOLVED paperclip-stall:queued "ok" 2>/dev/null || rc=$?
if [ "$rc" -eq 1 ]; then pass "brevo: HTTP 401 -> exit 1"; else fail "brevo 401: rc=$rc"; fi

echo
if [ "$FAILS" -eq 0 ]; then echo "all paperclip-stall-check tests passed"; else echo "$FAILS paperclip-stall-check test(s) failed" >&2; exit 1; fi
