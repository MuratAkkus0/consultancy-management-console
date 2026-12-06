#!/usr/bin/env bash
#
# Script-level tests for deploy/host/cmp-deploy-gate (AKK-543, F5; fix-plan §1
# tests 3-6 at repository level). The host negative tests run later on the
# host, through Relay.
#
# Real ssh-keygen -Y sign/verify and real GNU tar; sudo and logger are fakes on
# PATH (sudo runs the apply step as the same user, logger appends to a file).
# Everything lives in a temp directory: no root, no network.
# Needs bash, GNU tar and coreutils, OpenSSH >= 8.2 (CI: ubuntu-latest).
#
#   bash deploy/host/test/cmp-deploy-gate.test.sh
set -euo pipefail

GATE="$(cd "$(dirname "$0")/.." && pwd)/cmp-deploy-gate"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  FAILS=$((FAILS + 1))
}

ROOT="$WORK/root"
ME="$(id -un)"
mkdir -p "$ROOT/etc/cmp/installations" "$ROOT/home/pilot" "$ROOT/home/prod" "$ROOT/home/tiny" "$WORK/bin" "$WORK/keys"

# --- fakes -------------------------------------------------------------------
cat > "$WORK/bin/sudo" << 'FAKE'
#!/usr/bin/env bash
# sudo -n -u <user> -- <cmd> <args...>: runs <cmd> as the current user.
[ "$1" = -n ] && [ "$2" = -u ] && [ "$4" = -- ] || { echo "fake sudo: unexpected '$*'" >&2; exit 1; }
echo "$3 $5 ${*:6}" >> "$FAKE_SUDO_LOG"
shift 4
exec "$@"
FAKE
cat > "$WORK/bin/logger" << 'FAKE'
#!/usr/bin/env bash
# logger -t <tag> -p <prio> -- <message>
echo "${*: -1}" >> "$FAKE_JOURNAL"
FAKE
chmod +x "$WORK/bin/sudo" "$WORK/bin/logger"
export FAKE_SUDO_LOG="$WORK/sudo.log" FAKE_JOURNAL="$WORK/journal.log"
: > "$FAKE_SUDO_LOG"
: > "$FAKE_JOURNAL"

# --- installations, keys -------------------------------------------------------
for k in pilot prod rogue; do
  ssh-keygen -q -t ed25519 -N '' -C "test-$k" -f "$WORK/keys/$k"
done
write_conf() { # write_conf <inst> <web> <api> [max bytes]
  {
    echo "CMP_USER=$ME"
    echo "WEB_HOST=$2"
    echo "API_HOST=$3"
    echo "APP_PORT=3002"
    echo "FRONTEND_PORT=3011"
    if [ -n "${4:-}" ]; then echo "MAX_RELEASE_BYTES=$4"; fi
  } > "$ROOT/etc/cmp/installations/$1.conf"
  chmod 644 "$ROOT/etc/cmp/installations/$1.conf"
}
write_conf pilot app.pilot.example.test api.pilot.example.test
write_conf prod app.example.test api.example.test
write_conf tiny app.tiny.example.test api.tiny.example.test 2000
{
  printf 'cmp-pilot namespaces="cmp-pilot" %s\n' "$(cat "$WORK/keys/pilot.pub")"
  printf 'cmp-prod namespaces="cmp-prod" %s\n' "$(cat "$WORK/keys/prod.pub")"
  printf 'cmp-tiny namespaces="cmp-tiny" %s\n' "$(cat "$WORK/keys/pilot.pub")"
} > "$ROOT/etc/cmp/allowed_signers"
chmod 644 "$ROOT/etc/cmp/allowed_signers"

SHA="0123456789abcdef0123456789abcdef01234567"
SHA2="89abcdef0123456789abcdef0123456789abcdef"
P_WEB=app.pilot.example.test P_API=api.pilot.example.test

# --- bundles -------------------------------------------------------------------
# A backend release whose deploy script records how it was called.
new_tree() {
  local d="$WORK/tree-$1"
  rm -rf "$d"
  mkdir -p "$d/deploy" "$d/dist" "$d/.deploy"
  cat > "$d/deploy/remote-release.sh" << 'STUB'
echo "STUB backend inst=$CMP_INSTALLATION conf=$(basename "$CMP_CONF") args=$*"
echo "$CMP_INSTALLATION $*" > "$HOME/stub-ran"
STUB
  cat > "$d/.deploy/remote-release.sh" << 'STUB'
echo "STUB frontend inst=$CMP_INSTALLATION args=$*"
echo "frontend $CMP_INSTALLATION $*" > "$HOME/stub-ran"
STUB
  echo "console.log('server')" > "$d/dist/server.js"
  echo "$d"
}
bundle_from() { # bundle_from <tree> <out> [extra tar args...]
  local tree="$1" out="$2"
  shift 2
  tar -czPf "$out" -C "$tree" "$@"
}

# make_envelope <out> <inst> <component> <sha> <web> <api> <bundle> <key|none> [namespace] [env]
make_envelope() {
  local out="$1" inst="$2" comp="$3" sha="$4" web="$5" api="$6" bundle="$7" key="$8"
  local ns="${9:-cmp-$inst}" env="${10:-}" d
  d="$(mktemp -d "$WORK/env.XXXXXX")"
  printf 'cmp-release v1\ninst=%s\ncomponent=%s\nsha=%s\nweb_host=%s\napi_host=%s\n' \
    "$inst" "$comp" "$sha" "$web" "$api" > "$d/manifest"
  cp "$bundle" "$d/bundle.tgz"
  local members=(manifest bundle.tgz)
  if [ -n "$env" ]; then
    printf '%s\n' "$env" > "$d/env"
    members+=(env)
  fi
  tar -czf "$d/payload.tgz" -C "$d" "${members[@]}"
  if [ "$key" != none ]; then
    ssh-keygen -q -Y sign -f "$WORK/keys/$key" -n "$ns" "$d/payload.tgz" 2> /dev/null
    tar -cf "$out" -C "$d" payload.tgz payload.tgz.sig
  else
    tar -cf "$out" -C "$d" payload.tgz
  fi
}

# run_gate <command> <envelope>: sets RC and OUT.
run_gate() {
  RC=0
  OUT="$(SSH_ORIGINAL_COMMAND="$1" CMP_GATE_TEST_ROOT="$ROOT" PATH="$WORK/bin:$PATH" \
    bash "$GATE" < "$2" 2>&1)" || RC=$?
}

release_dir() { echo "$ROOT/home/$1/apps/consultancy-$2/releases/$3"; }

# expect_reject <name> <command> <envelope> <journal reason>
expect_reject() {
  local name="$1" before
  before="$(wc -l < "$FAKE_SUDO_LOG")"
  run_gate "$2" "$3"
  if [ "$RC" -ne 2 ]; then
    fail "$name: expected exit 2, got $RC: $OUT"
    return
  fi
  if [ "$(wc -l < "$FAKE_SUDO_LOG")" -ne "$before" ]; then
    fail "$name: the apply step was started"
    return
  fi
  if ! grep -q "result=rejected:$4\$" <<< "$(tail -n 1 "$FAKE_JOURNAL")"; then
    fail "$name: journal says '$(tail -n 1 "$FAKE_JOURNAL")', expected result=rejected:$4"
    return
  fi
  pass "$name"
}

T="$(new_tree base)"
bundle_from "$T" "$WORK/good.tgz" deploy dist
GOOD_ENV="$WORK/good.tar"
make_envelope "$GOOD_ENV" pilot backend "$SHA" "$P_WEB" "$P_API" "$WORK/good.tgz" pilot cmp-pilot "NODE_ENV=production"
GOOD_CMD="release pilot backend $SHA $P_WEB $P_API"

# --- 1. a valid signed release deploys -------------------------------------------
run_gate "$GOOD_CMD" "$GOOD_ENV"
if [ "$RC" -eq 0 ] && grep -q "STUB backend inst=pilot conf=pilot.conf args=$SHA $P_WEB $P_API" <<< "$OUT"; then
  pass "valid signed release: unpacked and its deploy script ran with the installation and conf"
else
  fail "valid signed release: rc=$RC $OUT"
fi
if [ -f "$(release_dir pilot backend "$SHA")/dist/server.js" ]; then
  pass "valid signed release: unpacked to ~/apps/consultancy-backend/releases/<sha>"
else
  fail "valid signed release: release directory missing"
fi
envf="$ROOT/home/pilot/apps/consultancy-backend/shared/.env"
if [ "$(cat "$envf" 2> /dev/null)" = "NODE_ENV=production" ] && [ "$(stat -c %a "$envf")" = 600 ]; then
  pass "valid signed release: signed env file written to shared/.env, mode 600"
else
  fail "valid signed release: shared/.env wrong or not 600"
fi
if grep -q "^inst=pilot component=backend sha=$SHA mode=gate result=ok$" "$FAKE_JOURNAL"; then
  pass "journal: installation, sha and result logged (result=ok)"
else
  fail "journal: no ok line: $(cat "$FAKE_JOURNAL")"
fi
if grep -q "^$ME /.*cmp-deploy-gate apply pilot backend $SHA $P_WEB $P_API$" "$FAKE_SUDO_LOG"; then
  pass "gate hands over through 'sudo -u <owner> cmp-deploy-gate apply <inst> ...'"
else
  fail "unexpected sudo call: $(cat "$FAKE_SUDO_LOG")"
fi

# Redeploying the same sha keeps the directory (and files not in the bundle).
touch "$(release_dir pilot backend "$SHA")/node_modules-marker"
run_gate "$GOOD_CMD" "$GOOD_ENV"
if [ "$RC" -eq 0 ] && [ -f "$(release_dir pilot backend "$SHA")/node_modules-marker" ]; then
  pass "redeploy of the same sha: succeeds, existing files kept"
else
  fail "redeploy of the same sha: rc=$RC $OUT"
fi

# Frontend component runs .deploy/remote-release.sh.
bundle_from "$T" "$WORK/fe.tgz" .deploy dist
make_envelope "$WORK/fe.tar" pilot frontend "$SHA2" "$P_WEB" "$P_API" "$WORK/fe.tgz" pilot
run_gate "release pilot frontend $SHA2 $P_WEB $P_API" "$WORK/fe.tar"
if [ "$RC" -eq 0 ] && grep -q "STUB frontend inst=pilot" <<< "$OUT"; then
  pass "frontend release: unpacked and .deploy/remote-release.sh ran"
else
  fail "frontend release: rc=$RC $OUT"
fi

# --- 2. command grammar --------------------------------------------------------------
expect_reject "no command (interactive login)" "" "$GOOD_ENV" bad-command
expect_reject "'bash -s'" "bash -s" "$GOOD_ENV" bad-command
expect_reject "'id'" "id" "$GOOD_ENV" bad-command
expect_reject "shell syntax in a host ('a;id')" "release pilot backend $SHA a;id $P_API" "$GOOD_ENV" bad-command
expect_reject "extra argument" "$GOOD_CMD extra" "$GOOD_ENV" bad-command
expect_reject "missing argument" "release pilot backend $SHA $P_WEB" "$GOOD_ENV" bad-command
expect_reject "tab instead of space" "release	pilot backend $SHA $P_WEB $P_API" "$GOOD_ENV" bad-command
expect_reject "two spaces" "release  pilot backend $SHA $P_WEB $P_API" "$GOOD_ENV" bad-command
expect_reject "upper-case host" "release pilot backend $SHA App.pilot.example.test $P_API" "$GOOD_ENV" bad-command
expect_reject "other verb" "deploy pilot backend $SHA $P_WEB $P_API" "$GOOD_ENV" bad-command
expect_reject "unknown component" "release pilot database $SHA $P_WEB $P_API" "$GOOD_ENV" bad-component
expect_reject "unknown installation" "release staging backend $SHA $P_WEB $P_API" "$GOOD_ENV" unknown-inst
expect_reject "installation name with a path ('..')" "release .. backend $SHA $P_WEB $P_API" "$GOOD_ENV" bad-inst

# --- 3. bad sha ------------------------------------------------------------------------
expect_reject "bad sha: short" "release pilot backend 0123456 $P_WEB $P_API" "$GOOD_ENV" bad-sha
expect_reject "bad sha: 41 hex" "release pilot backend ${SHA}0 $P_WEB $P_API" "$GOOD_ENV" bad-sha
expect_reject "bad sha: not hex" "release pilot backend ${SHA:0:39}g $P_WEB $P_API" "$GOOD_ENV" bad-sha
# '/' and upper case never pass the character check, so these stop earlier.
expect_reject "bad sha: path" "release pilot backend ../../../../etc/passwd $P_WEB $P_API" "$GOOD_ENV" bad-command
expect_reject "bad sha: upper-case hex" "release pilot backend ${SHA^^} $P_WEB $P_API" "$GOOD_ENV" bad-command

# --- 4. host allowlist -----------------------------------------------------------------
expect_reject "bad host: production's web host on the pilot" "release pilot backend $SHA app.example.test $P_API" "$GOOD_ENV" host-not-allowed
expect_reject "bad host: production's api host on the pilot" "release pilot backend $SHA $P_WEB api.example.test" "$GOOD_ENV" host-not-allowed
expect_reject "bad host: web and api swapped" "release pilot backend $SHA $P_API $P_WEB" "$GOOD_ENV" host-not-allowed

# --- 5. signatures ---------------------------------------------------------------------
make_envelope "$WORK/unsigned.tar" pilot backend "$SHA" "$P_WEB" "$P_API" "$WORK/good.tgz" none
expect_reject "unsigned release (no signature file)" "$GOOD_CMD" "$WORK/unsigned.tar" bad-envelope

d="$(mktemp -d "$WORK/emptysig.XXXXXX")"
tar -xf "$GOOD_ENV" -C "$d"
: > "$d/payload.tgz.sig"
tar -cf "$WORK/emptysig.tar" -C "$d" payload.tgz payload.tgz.sig
expect_reject "empty signature file" "$GOOD_CMD" "$WORK/emptysig.tar" bad-signature

make_envelope "$WORK/rogue.tar" pilot backend "$SHA" "$P_WEB" "$P_API" "$WORK/good.tgz" rogue
expect_reject "signed with an unknown key" "$GOOD_CMD" "$WORK/rogue.tar" bad-signature

make_envelope "$WORK/wrongns.tar" pilot backend "$SHA" "$P_WEB" "$P_API" "$WORK/good.tgz" pilot file
expect_reject "pilot key, wrong namespace ('file')" "$GOOD_CMD" "$WORK/wrongns.tar" bad-signature

make_envelope "$WORK/prodns.tar" pilot backend "$SHA" "$P_WEB" "$P_API" "$WORK/good.tgz" pilot cmp-prod
expect_reject "pilot key, namespace cmp-prod" "$GOOD_CMD" "$WORK/prodns.tar" bad-signature

make_envelope "$WORK/pilot-to-prod.tar" prod backend "$SHA" app.example.test api.example.test "$WORK/good.tgz" pilot
expect_reject "signed with the pilot key, sent to prod" "release prod backend $SHA app.example.test api.example.test" "$WORK/pilot-to-prod.tar" bad-signature

make_envelope "$WORK/prod-to-pilot.tar" pilot backend "$SHA" "$P_WEB" "$P_API" "$WORK/good.tgz" prod
expect_reject "signed with the prod key, sent to the pilot" "$GOOD_CMD" "$WORK/prod-to-pilot.tar" bad-signature

# A valid pilot signature whose manifest names another sha / host / component.
expect_reject "signed manifest for another sha" "release pilot backend $SHA2 $P_WEB $P_API" "$GOOD_ENV" manifest-mismatch
expect_reject "signed backend release sent as frontend" "release pilot frontend $SHA $P_WEB $P_API" "$GOOD_ENV" manifest-mismatch

# Tampering after signing.
d="$(mktemp -d "$WORK/tamper.XXXXXX")"
tar -xf "$GOOD_ENV" -C "$d"
mkdir "$d/p" && tar -xzf "$d/payload.tgz" -C "$d/p"
echo "NODE_OPTIONS=--require /tmp/x" >> "$d/p/env"
tar -czf "$d/payload.tgz" -C "$d/p" manifest bundle.tgz env
tar -cf "$WORK/tamper.tar" -C "$d" payload.tgz payload.tgz.sig
expect_reject "env file changed after signing" "$GOOD_CMD" "$WORK/tamper.tar" bad-signature

# --- 6. envelope shape and size ---------------------------------------------------------
d="$(mktemp -d "$WORK/extra.XXXXXX")"
tar -xf "$GOOD_ENV" -C "$d"
echo x > "$d/extra"
tar -cf "$WORK/extra.tar" -C "$d" payload.tgz payload.tgz.sig extra
expect_reject "extra member in the envelope" "$GOOD_CMD" "$WORK/extra.tar" bad-envelope

: > "$WORK/empty.tar"
expect_reject "empty input" "$GOOD_CMD" "$WORK/empty.tar" empty

head -c 5000 /dev/urandom > "$WORK/big.tgz"
make_envelope "$WORK/big.tar" tiny backend "$SHA" app.tiny.example.test api.tiny.example.test "$WORK/big.tgz" pilot
expect_reject "release above the size cap" "release tiny backend $SHA app.tiny.example.test api.tiny.example.test" "$WORK/big.tar" too-large

# --- 7. paths inside the release ----------------------------------------------------------
# signed_bundle <name> <tree> <tar args...>: a correctly signed pilot envelope
signed_bundle() {
  local name="$1" tree="$2"
  shift 2
  bundle_from "$tree" "$WORK/$name.tgz" "$@"
  make_envelope "$WORK/$name.tar" pilot backend "$SHA2" "$P_WEB" "$P_API" "$WORK/$name.tgz" pilot
}
CMD2="release pilot backend $SHA2 $P_WEB $P_API"

T="$(new_tree trav)"
mkdir -p "$WORK/tree-trav-outside" && echo evil > "$WORK/evil-file"
signed_bundle trav "$T" deploy dist ../evil-file
expect_reject "path traversal ('../evil-file')" "$CMD2" "$WORK/trav.tar" path-traversal

T="$(new_tree trav2)"
signed_bundle trav2 "$T" deploy dist/../dist/server.js
expect_reject "path traversal ('dist/../dist/server.js')" "$CMD2" "$WORK/trav2.tar" path-traversal

T="$(new_tree abs)"
signed_bundle abs "$T" deploy dist "$WORK/evil-file"
expect_reject "absolute path" "$CMD2" "$WORK/abs.tar" path-absolute

T="$(new_tree symabs)"
ln -s /etc/passwd "$T/dist/passwd"
signed_bundle symabs "$T" deploy dist
expect_reject "symlink to an absolute path" "$CMD2" "$WORK/symabs.tar" symlink-outside

T="$(new_tree symrel)"
ln -s ../../../../home "$T/deploy/up"
signed_bundle symrel "$T" deploy dist
expect_reject "symlink pointing outside ('../../../../home')" "$CMD2" "$WORK/symrel.tar" symlink-outside

T="$(new_tree symedge)"
ln -s ../.. "$T/dist/edge"
signed_bundle symedge "$T" deploy dist
expect_reject "symlink one level above the release root ('dist/../..')" "$CMD2" "$WORK/symedge.tar" symlink-outside

# A chain of symlinks that each look inside the release, but together point
# above it ("d/l -> .." resolves to the root, "d/l/l2 -> .." to its parent),
# and a member written through them.
T="$(new_tree chain)"
mkdir -p "$T/d"
ln -s .. "$T/d/l"
mkdir -p "$WORK/chain-build/d/l"
ln -s .. "$WORK/chain-build/d/l/l2"
mkdir -p "$WORK/chain-build/d/l/l2x" && echo evil > "$WORK/chain-build/d/l/l2x/x"
# Built member by member so tar stores the paths as given.
tar -cPf "$WORK/chain.tar" -C "$T" deploy dist d/l
tar -rPf "$WORK/chain.tar" -C "$WORK/chain-build" d/l/l2
tar -rPf "$WORK/chain.tar" -C "$WORK/chain-build" --transform 's,^d/l/l2x,d/l/l2,' d/l/l2x/x
gzip -c "$WORK/chain.tar" > "$WORK/chain.tgz"
make_envelope "$WORK/chain.env.tar" pilot backend "$SHA2" "$P_WEB" "$P_API" "$WORK/chain.tgz" pilot
expect_reject "symlink chain resolving above the release, file written through it" "$CMD2" "$WORK/chain.env.tar" path-through-symlink

T="$(new_tree through)"
ln -s dist "$T/alias"
mkdir -p "$WORK/through-build/alias" && echo x > "$WORK/through-build/alias/extra.js"
tar -cPf "$WORK/through.tar" -C "$T" deploy dist alias
tar -rPf "$WORK/through.tar" -C "$WORK/through-build" alias/extra.js
gzip -c "$WORK/through.tar" > "$WORK/through.tgz"
make_envelope "$WORK/through.env.tar" pilot backend "$SHA2" "$P_WEB" "$P_API" "$WORK/through.tgz" pilot
expect_reject "member written through an inside symlink" "$CMD2" "$WORK/through.env.tar" path-through-symlink

T="$(new_tree hard)"
ln "$T/dist/server.js" "$T/dist/hard.js"
signed_bundle hard "$T" deploy dist
expect_reject "hard link" "$CMD2" "$WORK/hard.tar" hardlink

T="$(new_tree fifo)"
mkfifo "$T/dist/pipe"
signed_bundle fifo "$T" deploy dist
expect_reject "FIFO in the release" "$CMD2" "$WORK/fifo.tar" special-file

if [ ! -e "$(release_dir pilot backend "$SHA2")" ] && [ -z "$(find "$ROOT/home/pilot/apps/consultancy-backend/releases" -maxdepth 1 -name '.staging-*')" ]; then
  pass "rejected releases left nothing behind (no release or staging directory)"
else
  fail "a rejected release left files behind"
fi

T="$(new_tree symok)"
ln -s server.js "$T/dist/index.js"
ln -s ../dist "$T/deploy/dist-link"
signed_bundle symok "$T" deploy dist
run_gate "$CMD2" "$WORK/symok.tar"
if [ "$RC" -eq 0 ] && [ -L "$(release_dir pilot backend "$SHA2")/dist/index.js" ]; then
  pass "symlinks that stay inside the release are accepted"
else
  fail "inside symlinks: rc=$RC $OUT"
fi

# --- 8. the apply step re-checks on its own --------------------------------------------------
RC=0
OUT="$(CMP_GATE_TEST_ROOT="$ROOT" PATH="$WORK/bin:$PATH" bash "$GATE" apply pilot backend "$SHA" "$P_WEB" "$P_API" < "$WORK/rogue.tar" 2>&1)" || RC=$?
if [ "$RC" -eq 2 ] && grep -q "signature does not verify" <<< "$OUT"; then
  pass "apply step called directly with a bad signature: rejected"
else
  fail "apply step direct: rc=$RC $OUT"
fi
RC=0
OUT="$(CMP_GATE_TEST_ROOT="$ROOT" PATH="$WORK/bin:$PATH" bash "$GATE" apply pilot backend "$SHA" app.example.test "$P_API" < "$GOOD_ENV" 2>&1)" || RC=$?
if [ "$RC" -eq 2 ] && grep -q "allowlist" <<< "$OUT"; then
  pass "apply step called directly with a foreign host: rejected"
else
  fail "apply step direct host: rc=$RC $OUT"
fi
RC=0
OUT="$(CMP_GATE_TEST_ROOT="$ROOT" PATH="$WORK/bin:$PATH" bash "$GATE" bogus 2>&1)" || RC=$?
if [ "$RC" -eq 2 ]; then pass "unexpected arguments: rejected"; else fail "unexpected arguments: rc=$RC"; fi

# --- 9. a failing deploy script is reported, exit 3 ------------------------------------------
T="$(new_tree failing)"
echo 'echo "deploy script failing"; exit 7' > "$T/deploy/remote-release.sh"
bundle_from "$T" "$WORK/failing.tgz" deploy dist
SHA3="fedcba9876543210fedcba9876543210fedcba98"
make_envelope "$WORK/failing.tar" pilot backend "$SHA3" "$P_WEB" "$P_API" "$WORK/failing.tgz" pilot
run_gate "release pilot backend $SHA3 $P_WEB $P_API" "$WORK/failing.tar"
if [ "$RC" -eq 3 ] && grep -q "^inst=pilot component=backend sha=$SHA3 mode=gate result=failed:3$" "$FAKE_JOURNAL"; then
  pass "failing deploy script: exit 3, journal result=failed:3"
else
  fail "failing deploy script: rc=$RC journal=$(tail -n 2 "$FAKE_JOURNAL")"
fi

# --- 10. untrusted conf / signers files ----------------------------------------------------------
chmod 666 "$ROOT/etc/cmp/installations/pilot.conf"
expect_reject "group/world-writable installation conf" "$GOOD_CMD" "$GOOD_ENV" unknown-inst
chmod 644 "$ROOT/etc/cmp/installations/pilot.conf"
mv "$ROOT/etc/cmp/installations/pilot.conf" "$WORK/pilot.conf"
ln -s "$WORK/pilot.conf" "$ROOT/etc/cmp/installations/pilot.conf"
expect_reject "installation conf that is a symlink" "$GOOD_CMD" "$GOOD_ENV" unknown-inst
rm "$ROOT/etc/cmp/installations/pilot.conf"
mv "$WORK/pilot.conf" "$ROOT/etc/cmp/installations/pilot.conf"
chmod 664 "$ROOT/etc/cmp/allowed_signers"
expect_reject "group-writable allowed_signers" "$GOOD_CMD" "$GOOD_ENV" no-signers
chmod 644 "$ROOT/etc/cmp/allowed_signers"

# --- 11. the journal never carries unchecked input or the env file -----------------------------
if grep -q "a;id\|NODE_ENV\|NODE_OPTIONS\|etc/passwd" "$FAKE_JOURNAL"; then
  fail "journal contains unchecked input or env content"
else
  pass "journal holds only checked values (no command text, no env content)"
fi
if grep -qv '^inst=[a-z0-9-]* component=[a-z-]* sha=[0-9a-f-]* mode=\(gate\|apply\) result=[a-z0-9:-]*$' "$FAKE_JOURNAL"; then
  fail "journal line in an unexpected format: $(grep -v '^inst=' "$FAKE_JOURNAL" | head -n 3)"
else
  pass "every journal line is 'inst=… component=… sha=… mode=… result=…'"
fi

echo "journal lines written: $(wc -l < "$FAKE_JOURNAL")"
if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all cmp-deploy-gate tests passed"
