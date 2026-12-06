#!/usr/bin/env bash
#
# Tests for deploy/host/cmp-caddy-site (AKK-543, Aegis R2): the Caddy site is
# rendered only from the root-owned conf and template, for exactly one
# installation, and a failed validate or reload restores the previous file.
# caddy and systemctl are fakes on PATH.
#
#   bash deploy/host/test/cmp-caddy-site.test.sh
set -euo pipefail

HELPER="$(cd "$(dirname "$0")/.." && pwd)/cmp-caddy-site"
TEMPLATE_SRC="$(cd "$(dirname "$0")/../.." && pwd)/caddy/consultancy.caddy"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  FAILS=$((FAILS + 1))
}

R="$WORK/root"
mkdir -p "$R/etc/cmp/installations" "$R/etc/caddy/sites/pilot" "$R/etc/caddy/sites/prod" "$R/usr/local/share/cmp" "$WORK/bin"
install -m 644 "$TEMPLATE_SRC" "$R/usr/local/share/cmp/consultancy.caddy"
echo 'import sites/*/*.caddy' > "$R/etc/caddy/Caddyfile"
write_conf() { # write_conf <inst> <web> <api> <app port> <web port>
  printf 'CMP_USER=cmp_%s\nWEB_HOST=%s\nAPI_HOST=%s\nAPP_PORT=%s\nFRONTEND_PORT=%s\nCADDY_DIR=/etc/caddy/sites/%s\nMAX_BODY=2MB\n' \
    "$1" "$2" "$3" "$4" "$5" "$1" > "$R/etc/cmp/installations/$1.conf"
  chmod 644 "$R/etc/cmp/installations/$1.conf"
}
write_conf pilot app.pilot.example.test api.pilot.example.test 3002 3011
write_conf prod app.example.test api.example.test 3001 3010

cat > "$WORK/bin/caddy" << 'FAKE'
#!/usr/bin/env bash
echo "caddy $*" >> "$FAKE_CALLS"
if [ -f "$FAKE_STATE/validate-fails" ]; then echo "Error: adapting config: bad"; exit 1; fi
FAKE
cat > "$WORK/bin/systemctl" << 'FAKE'
#!/usr/bin/env bash
echo "systemctl $*" >> "$FAKE_CALLS"
if [ -f "$FAKE_STATE/reload-fails" ] && [ ! -f "$FAKE_STATE/reload-failed-once" ]; then
  touch "$FAKE_STATE/reload-failed-once"; exit 1
fi
FAKE
chmod +x "$WORK/bin/caddy" "$WORK/bin/systemctl"
export FAKE_CALLS="$WORK/calls.log" FAKE_STATE="$WORK/state"
mkdir -p "$FAKE_STATE"
: > "$FAKE_CALLS"

run_helper() { # run_helper <args...> (SUDO_USER from $AS)
  RC=0
  OUT="$(env SUDO_USER="${AS:-}" CMP_CADDY_TEST_ROOT="$R" PATH="$WORK/bin:$PATH" bash "$HELPER" "$@" 2>&1)" || RC=$?
}
SITE="$R/etc/caddy/sites/pilot/consultancy.caddy"

# --- 1. renders from conf + template, validates, reloads -----------------------
AS=cmp_pilot run_helper pilot
if [ "$RC" -eq 0 ] && grep -q '^app.pilot.example.test {' "$SITE" && grep -q '^api.pilot.example.test {' "$SITE" &&
  grep -q 'reverse_proxy 127.0.0.1:3011' "$SITE" && grep -q 'reverse_proxy 127.0.0.1:3002' "$SITE" &&
  grep -q 'max_size 2MB' "$SITE" && ! grep -q '__[A-Z_]*__' "$SITE"; then
  pass "renders hosts, both ports and the body limit from the conf; no placeholder left"
else
  fail "render: rc=$RC $OUT"
fi
if grep -q "^caddy validate --config $R/etc/caddy/Caddyfile --adapter caddyfile$" "$FAKE_CALLS" &&
  grep -q "^systemctl reload caddy$" "$FAKE_CALLS" && [ "$(stat -c %a "$SITE")" = 644 ]; then
  pass "validates the whole Caddyfile, then reloads; site file mode 644"
else
  fail "validate/reload calls: $(cat "$FAKE_CALLS")"
fi
if ! grep -qE '^[[:space:]]*log([[:space:]]|$)' "$SITE"; then pass "rendered site has no log directive"; else fail "log directive in the site"; fi

# --- 2. unchanged: no reload -----------------------------------------------------
: > "$FAKE_CALLS"
AS=cmp_pilot run_helper pilot
if [ "$RC" -eq 0 ] && grep -q unchanged <<< "$OUT" && [ ! -s "$FAKE_CALLS" ]; then
  pass "second run: unchanged, no validate and no reload"
else
  fail "unchanged run: rc=$RC calls=$(cat "$FAKE_CALLS")"
fi

# --- 3. refusals: nothing changed -----------------------------------------------
expect_refused() { # expect_refused <name> <args...>
  local name="$1" before
  shift
  before="$(sha256sum "$SITE" | cut -d' ' -f1)"
  : > "$FAKE_CALLS"
  run_helper "$@"
  if [ "$RC" -eq 2 ] && [ "$(sha256sum "$SITE" | cut -d' ' -f1)" = "$before" ] && [ ! -s "$FAKE_CALLS" ]; then
    pass "$name: refused (exit 2), site untouched, Caddy not touched"
  else
    fail "$name: rc=$RC calls=$(cat "$FAKE_CALLS") $OUT"
  fi
}
AS=cmp_pilot expect_refused "no argument"
AS=cmp_pilot expect_refused "extra argument" pilot extra
AS=cmp_pilot expect_refused "pilot user asks for prod's site" prod
AS=cmp_pilot expect_refused "path as installation name" ../prod
AS=cmp_pilot expect_refused "unknown installation" staging

# A conf value that could inject Caddy syntax.
cp "$R/etc/cmp/installations/pilot.conf" "$WORK/pilot.conf.bak"
sed -i 's/^WEB_HOST=.*/WEB_HOST=app.pilot.example.test { root * \/var\/lib\/caddy/' "$R/etc/cmp/installations/pilot.conf"
AS=cmp_pilot expect_refused "Caddy syntax in a conf host value"
cp "$WORK/pilot.conf.bak" "$R/etc/cmp/installations/pilot.conf"
sed -i 's/^MAX_BODY=.*/MAX_BODY=2MB }\n\tlog/' "$R/etc/cmp/installations/pilot.conf"
AS=cmp_pilot expect_refused "bad MAX_BODY in the conf"
cp "$WORK/pilot.conf.bak" "$R/etc/cmp/installations/pilot.conf"
chmod 664 "$R/etc/cmp/installations/pilot.conf"
AS=cmp_pilot expect_refused "group-writable conf"
chmod 644 "$R/etc/cmp/installations/pilot.conf"
chmod 666 "$R/usr/local/share/cmp/consultancy.caddy"
AS=cmp_pilot expect_refused "world-writable template"
chmod 644 "$R/usr/local/share/cmp/consultancy.caddy"
cp "$R/usr/local/share/cmp/consultancy.caddy" "$WORK/template.bak"
echo '__NEW_PLACEHOLDER__ { }' >> "$R/usr/local/share/cmp/consultancy.caddy"
AS=cmp_pilot expect_refused "template with an unknown placeholder"
cp "$WORK/template.bak" "$R/usr/local/share/cmp/consultancy.caddy"

# --- 4. validate fails: previous file restored -----------------------------------
before="$(cat "$SITE")"
sed -i 's/^APP_PORT=.*/APP_PORT=3005/' "$R/etc/cmp/installations/pilot.conf"
touch "$FAKE_STATE/validate-fails"
: > "$FAKE_CALLS"
AS=cmp_pilot run_helper pilot
rm -f "$FAKE_STATE/validate-fails"
if [ "$RC" -eq 1 ] && [ "$(cat "$SITE")" = "$before" ] && grep -q "^systemctl reload caddy$" "$FAKE_CALLS"; then
  pass "caddy validate fails: exit 1, previous site restored and reloaded"
else
  fail "validate failure: rc=$RC $OUT"
fi

# --- 5. reload fails: previous file restored -------------------------------------
touch "$FAKE_STATE/reload-fails"
AS=cmp_pilot run_helper pilot
rm -f "$FAKE_STATE/reload-fails" "$FAKE_STATE/reload-failed-once"
if [ "$RC" -eq 1 ] && [ "$(cat "$SITE")" = "$before" ]; then
  pass "reload fails: exit 1, previous site restored"
else
  fail "reload failure: rc=$RC $OUT"
fi
cp "$WORK/pilot.conf.bak" "$R/etc/cmp/installations/pilot.conf"

# --- 6. first site, validate fails: the new file is removed again ---------------
touch "$FAKE_STATE/validate-fails"
AS=cmp_prod run_helper prod
rm -f "$FAKE_STATE/validate-fails"
if [ "$RC" -eq 1 ] && [ ! -e "$R/etc/caddy/sites/prod/consultancy.caddy" ]; then
  pass "first site of an installation, validate fails: new file removed"
else
  fail "first-site failure: rc=$RC"
fi

# --- 7. root may render any installation; no temp files left -------------------
AS=root run_helper prod
if [ "$RC" -eq 0 ] && grep -q '^app.example.test {' "$R/etc/caddy/sites/prod/consultancy.caddy"; then
  pass "root (sudo from root) renders prod's site"
else
  fail "root render: rc=$RC $OUT"
fi
if [ -z "$(find "$R/etc/caddy/sites" -name '.consultancy.caddy.*')" ]; then
  pass "no temporary or backup files left in the site directories"
else
  fail "leftover files: $(find "$R/etc/caddy/sites" -name '.consultancy.caddy.*')"
fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all cmp-caddy-site tests passed"
