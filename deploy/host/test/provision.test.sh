#!/usr/bin/env bash
#
# Tests for deploy/host/provision.sh (AKK-543; fix-plan §4 test 10 at
# repository level): port and host collisions are refused without any change,
# a re-run is idempotent, and a fresh run sets up user, conf, sudoers, sshd,
# nftables owner rules, hidepid and rootless Docker.
#
# Runs as a normal user in test mode: every path lives under a temp root and
# the system commands (useradd, nft, sshd, mount, ...) are fakes on PATH that
# record their calls. Needs bash, GNU coreutils/findutils (CI: ubuntu-latest).
#
#   bash deploy/host/test/provision.test.sh
#
# The fake command bodies below are single-quoted on purpose (they expand
# when the fake runs), hence SC2016 is off for this file.
# shellcheck disable=SC2016
set -euo pipefail

PROVISION="$(cd "$(dirname "$0")/.." && pwd)/provision.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  FAILS=$((FAILS + 1))
}
[ "$(id -u)" -ne 0 ] || {
  echo "run as a normal user (test mode is off for root)" >&2
  exit 1
}

R="$WORK/root"
CALLS="$WORK/calls.log"
export FAKE_ROOT="$R" FAKE_CALLS="$CALLS" FAKE_STATE="$WORK/state"
mkdir -p "$R/etc/caddy/sites" "$R/var/lib/caddy/.local/share/caddy" "$WORK/bin" "$FAKE_STATE"
cat > "$R/etc/passwd" << 'EOF'
root:x:0:0:root:/root:/bin/bash
caddy:x:998:998:Caddy:/var/lib/caddy:/usr/sbin/nologin
EOF
cat > "$R/etc/group" << 'EOF'
root:x:0:
adm:x:4:syslog,cmp_pilot
systemd-journal:x:999:
caddy:x:998:
EOF
: > "$R/etc/subuid"
: > "$R/etc/subgid"
printf 'UUID=abc / ext4 defaults 0 1\nproc /proc proc defaults 0 0\n' > "$R/etc/fstab"
printf '#!/usr/sbin/nft -f\nflush ruleset\n' > "$R/etc/nftables.conf"
printf '{\n\temail admin@example.test\n}\nimport sites/*/*.caddy\n' > "$R/etc/caddy/Caddyfile"
chmod 755 "$R/var/lib/caddy/.local/share/caddy"
echo "rw,nosuid,nodev,noexec,relatime" > "$FAKE_STATE/proc_opts"
: > "$FAKE_STATE/listening"
: > "$CALLS"

# --- fakes ------------------------------------------------------------------------
# The fake bodies are written out literally: their $ expand when they run.
fake() { # fake <name> <body>
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$FAKE_CALLS"\n%s\n' "$1" "$2" > "$WORK/bin/$1"
  chmod +x "$WORK/bin/$1"
}
fake getent '
db="$FAKE_ROOT/etc/$1"
[ -f "$db" ] || exit 2
grep -m1 "^$2:" "$db" || exit 2'
fake useradd '
user="${*: -1}" home="" shell=""
while [ $# -gt 1 ]; do
  case "$1" in --home-dir) home="$2"; shift ;; --shell) shell="$2"; shift ;; --comment) shift ;; esac
  shift
done
uid=$((1001 + $(grep -c . "$FAKE_ROOT/etc/passwd")))
echo "$user:x:$uid:$uid::$home:$shell" >> "$FAKE_ROOT/etc/passwd"
echo "$user:x:$uid:" >> "$FAKE_ROOT/etc/group"
echo "$user:$((100000 * uid)):65536" >> "$FAKE_ROOT/etc/subuid"
echo "$user:$((100000 * uid)):65536" >> "$FAKE_ROOT/etc/subgid"
mkdir -p "$FAKE_ROOT$home"'
fake groupadd 'echo "${*: -1}:x:997:" >> "$FAKE_ROOT/etc/group"'
fake gpasswd '
# gpasswd -d <user> <group>
sed -i -E "/^$3:/ { s/([:,])$2(,|$)/\1/; s/,$// }" "$FAKE_ROOT/etc/group"'
fake chown ':'
fake loginctl ':'
fake runuser '
user="$2"
home="$(grep "^$user:" "$FAKE_ROOT/etc/passwd" | cut -d: -f6)"
mkdir -p "$FAKE_ROOT$home/.config/systemd/user"
touch "$FAKE_ROOT$home/.config/systemd/user/docker.service"'
fake nft ':'
fake visudo ':'
fake sshd ':'
fake systemctl ':'
fake mount 'echo "rw,hidepid=invisible,gid=997" > "$FAKE_STATE/proc_opts"'
fake findmnt 'cat "$FAKE_STATE/proc_opts"'
fake ss '
while read -r p; do [ -n "$p" ] && echo "LISTEN 0 4096 127.0.0.1:$p 0.0.0.0:*"; done < "$FAKE_STATE/listening"'

# run_provision <inst> [VAR=value ...]: sets RC and OUT.
run_provision() {
  local inst="$1"
  shift
  RC=0
  OUT="$(env -i HOME="$HOME" PATH="$WORK/bin:/usr/bin:/bin" CMP_PROVISION_TEST_ROOT="$R" \
    FAKE_ROOT="$FAKE_ROOT" FAKE_CALLS="$FAKE_CALLS" FAKE_STATE="$FAKE_STATE" "$@" \
    bash "$PROVISION" "$inst" 2>&1)" || RC=$?
}

tree_state() {
  (
    cd "$R"
    find . -printf '%p %m %s %l\n' | sort
    find . -type f -exec sha256sum {} + | sort
  ) | sha256sum
}

state_calls_since() { # state-changing fake calls after line $1 of the call log
  tail -n "+$(($1 + 1))" "$CALLS" | grep -vE '^(getent|ss|findmnt) ' || true
}

PILOT=(WEB_HOST=app.pilot.example.test API_HOST=api.pilot.example.test APP_PORT=3002 FRONTEND_PORT=3011
  PG_PORT=15433 VALKEY_PORT=16380 S3_BUCKET=pilot-bucket-test)
PROD=(WEB_HOST=app.example.test API_HOST=api.example.test APP_PORT=3001 FRONTEND_PORT=3010
  PG_PORT=15432 VALKEY_PORT=16379 S3_BUCKET=prod-bucket-test)

# expect_refused <name> <inst> <VAR=value ...>
expect_refused() {
  local name="$1" inst="$2" before_tree before_calls
  shift 2
  before_tree="$(tree_state)"
  before_calls="$(wc -l < "$CALLS")"
  run_provision "$inst" "$@"
  if [ "$RC" -ne 2 ]; then
    fail "$name: expected exit 2, got $RC: $OUT"
  elif [ "$(tree_state)" != "$before_tree" ]; then
    fail "$name: files changed"
  elif [ -n "$(state_calls_since "$before_calls")" ]; then
    fail "$name: system commands ran: $(state_calls_since "$before_calls" | tr '\n' ';')"
  else
    pass "$name: refused (exit 2), no file and no system state changed - $(grep -o 'refused.*' <<< "$OUT" | head -n 1)"
  fi
}

# --- 1. fresh pilot ---------------------------------------------------------------
mkdir -p "$R/home/cmp_pilot/.ssh"
echo "ssh-ed25519 AAAAagentkey agent" > "$R/home/cmp_pilot/.ssh/authorized_keys"
run_provision pilot "${PILOT[@]}"
if [ "$RC" -eq 0 ]; then pass "fresh pilot: provisioned (exit 0)"; else fail "fresh pilot: rc=$RC $OUT"; fi
conf="$R/etc/cmp/installations/pilot.conf"
if grep -qx "CMP_USER=cmp_pilot" "$conf" && grep -qx "PG_PORT=15433" "$conf" && grep -qx "WEB_HOST=app.pilot.example.test" "$conf" &&
  grep -qx "CADDY_DIR=/etc/caddy/sites/pilot" "$conf" && grep -qx "S3_BUCKET=pilot-bucket-test" "$conf" &&
  [ "$(stat -c %a "$conf")" = 644 ]; then
  pass "conf: user, ports, hosts, bucket and Caddy directory written, mode 644"
else
  fail "conf wrong: $(cat "$conf")"
fi
if grep -q "^useradd .*--shell /usr/sbin/nologin .* cmp_pilot$" "$CALLS" &&
  grep -q "^useradd --system .* cmp_deploy$" "$CALLS" && grep -q "^useradd --system .* cmp_ops$" "$CALLS"; then
  pass "users: cmp_pilot (no login shell), cmp_deploy and cmp_ops created"
else
  fail "users: $(grep useradd "$CALLS")"
fi
if [ "$(stat -c %a "$R/home/cmp_pilot")" = 700 ] && [ ! -e "$R/home/cmp_pilot/.ssh/authorized_keys" ]; then
  pass "cmp_pilot: home mode 700, authorized_keys removed"
else
  fail "cmp_pilot home: mode $(stat -c %a "$R/home/cmp_pilot"), keys present: $([ -e "$R/home/cmp_pilot/.ssh/authorized_keys" ] && echo yes)"
fi
if grep -q "^loginctl enable-linger cmp_pilot$" "$CALLS"; then pass "linger enabled for cmp_pilot"; else fail "no linger"; fi
if grep -q "^gpasswd -d cmp_pilot adm$" "$CALLS" && ! grep -qE "^(adm|systemd-journal):.*cmp_" "$R/etc/group"; then
  pass "no cmp_* user in adm or systemd-journal"
else
  fail "group membership: $(grep -E '^(adm|systemd-journal):' "$R/etc/group")"
fi
if [ "$(stat -c %a "$R/etc/caddy/sites/pilot")" = 755 ] && grep -q "^chown root:root $R/etc/caddy/sites/pilot$" "$CALLS" &&
  ! grep -q "^chown root:cmp_pilot $R/etc/caddy/sites/pilot$" "$CALLS"; then
  pass "Caddy directory /etc/caddy/sites/pilot: root:root 0755 (not writable by the installation, Aegis R2)"
else
  fail "Caddy directory: $(stat -c %a "$R/etc/caddy/sites/pilot")"
fi
if [ "$(stat -c %a "$R/usr/local/sbin/cmp-caddy-site")" = 755 ] &&
  cmp -s "$R/usr/local/share/cmp/consultancy.caddy" "$(dirname "$PROVISION")/../caddy/consultancy.caddy" &&
  [ "$(stat -c %a "$R/usr/local/share/cmp/consultancy.caddy")" = 644 ]; then
  pass "cmp-caddy-site (0755) and the root-owned site template (0644) installed"
else
  fail "helper or template not installed"
fi
if [ "$(stat -c %a "$R/var/lib/caddy/.local/share/caddy")" = 700 ]; then
  pass "Caddy TLS storage set to 0700"
else
  fail "Caddy storage mode $(stat -c %a "$R/var/lib/caddy/.local/share/caddy")"
fi
if grep -q "^chown cmp_pilot:cmp_pilot $R/var/lib/cmp-health/pilot$" "$CALLS"; then
  pass "health directory /var/lib/cmp-health/pilot owned by cmp_pilot"
else
  fail "health directory owner"
fi
sud="$R/etc/sudoers.d/cmp-pilot"
if grep -qx 'cmp_deploy ALL=(cmp_pilot) NOPASSWD: /usr/local/sbin/cmp-deploy-gate apply pilot \*' "$sud" &&
  grep -qx 'cmp_pilot ALL=(root) NOPASSWD: /usr/local/sbin/cmp-caddy-site pilot' "$sud" &&
  ! grep -q 'reload caddy' "$sud" &&
  [ "$(grep -cv '^#' "$sud")" -eq 2 ] && [ "$(stat -c %a "$sud")" = 440 ] && grep -q "^visudo -cqf " "$CALLS"; then
  pass "sudoers: exactly the gate line and 'cmp-caddy-site pilot' (no 'reload caddy'), visudo-checked, mode 440"
else
  fail "sudoers: $(cat "$sud")"
fi
ssh_d="$R/etc/ssh/sshd_config.d/50-cmp.conf"
if grep -q 'AuthorizedKeysFile none' "$ssh_d" && grep -q 'AuthorizedKeysFile /etc/ssh/cmp_authorized_keys/%u' "$ssh_d" &&
  grep -q "^sshd -t$" "$CALLS" && grep -q "^systemctl reload ssh$" "$CALLS"; then
  pass "sshd: no keys for cmp_<inst>, root-owned key files for cmp_deploy/cmp_ops, sshd -t before reload"
else
  fail "sshd drop-in or reload missing"
fi
nftf="$R/etc/nftables.d/cmp-owner.nft"
pilot_uid="$(grep '^cmp_pilot:' "$R/etc/passwd" | cut -d: -f3)"
if grep -q "ip daddr 127.0.0.1 tcp dport { 15433, 16380 } meta skuid != { 0, $pilot_uid } drop" "$nftf" &&
  grep -q "ip daddr 127.0.0.1 tcp dport { 3002, 3011 } meta skuid != { 0, $pilot_uid, 998 } drop" "$nftf" &&
  grep -q "^nft -c -f " "$CALLS" && grep -q "^nft -f $nftf$" "$CALLS" && grep -qF 'include "/etc/nftables.d/cmp-owner.nft"' "$R/etc/nftables.conf"; then
  pass "nftables: database/cache ports only for uid $pilot_uid and root; app ports also for caddy; checked, loaded, persistent"
else
  fail "nftables: $(cat "$nftf")"
fi
if [ "$(grep -c 'tcp dport 2019 meta skuid != { 0, 998 } drop' "$nftf")" -eq 2 ]; then
  pass "nftables: Caddy admin API (2019) only for root and caddy, IPv4 and IPv6 (Aegis R1)"
else
  fail "nftables: $(cat "$nftf")"
fi
if grep -qx 'proc /proc proc defaults,hidepid=invisible,gid=proc 0 0' "$R/etc/fstab" && [ "$(grep -c '/proc' "$R/etc/fstab")" -eq 1 ] &&
  grep -q "^mount -o remount,hidepid=invisible,gid=proc /proc$" "$CALLS" &&
  grep -q 'SupplementaryGroups=proc' "$R/etc/systemd/system/systemd-logind.service.d/50-cmp-hidepid.conf"; then
  pass "/proc: hidepid=invisible in fstab (one line), remounted, logind keeps access"
else
  fail "hidepid: $(cat "$R/etc/fstab")"
fi
if grep -q "^runuser -u cmp_pilot -- env .* dockerd-rootless-setuptool.sh install$" "$CALLS"; then
  pass "rootless Docker installed as cmp_pilot"
else
  fail "rootless Docker not installed"
fi
if [ -f "$R/usr/local/sbin/cmp-deploy-gate" ] && [ "$(stat -c %a "$R/usr/local/sbin/cmp-health")" = 755 ]; then
  pass "cmp-deploy-gate and cmp-health installed (0755)"
else
  fail "host commands not installed"
fi

# --- 2. idempotent re-runs -----------------------------------------------------------
before_tree="$(tree_state)"
before_calls="$(wc -l < "$CALLS")"
run_provision pilot "${PILOT[@]}"
if [ "$RC" -eq 0 ] && [ "$(tree_state)" = "$before_tree" ]; then
  pass "re-run with the same values: exit 0, no file changed"
else
  fail "re-run: rc=$RC, files changed: $([ "$(tree_state)" != "$before_tree" ] && echo yes) $OUT"
fi
again="$(state_calls_since "$before_calls" | grep -E '^(useradd|groupadd|gpasswd|runuser|mount|sshd|systemctl reload|systemctl restart)' || true)"
if [ -z "$again" ]; then
  pass "re-run: no user, group, mount, sshd, logind or Docker change repeated"
else
  fail "re-run repeated: $again"
fi
run_provision pilot
if [ "$RC" -eq 0 ] && [ "$(tree_state)" = "$before_tree" ]; then
  pass "re-run without values (taken from the conf): exit 0, no file changed"
else
  fail "re-run from conf: rc=$RC $OUT"
fi

# --- 3. collisions: refused, nothing changed ------------------------------------------
expect_refused "port collision: prod PG_PORT = pilot's" prod "${PROD[@]}" PG_PORT=15433
expect_refused "port collision: prod APP_PORT = pilot's FRONTEND_PORT" prod "${PROD[@]}" APP_PORT=3011
expect_refused "host collision: prod WEB_HOST = pilot's" prod "${PROD[@]}" WEB_HOST=app.pilot.example.test
expect_refused "host collision: prod API_HOST = pilot's WEB_HOST" prod "${PROD[@]}" API_HOST=app.pilot.example.test
echo 15432 > "$FAKE_STATE/listening"
expect_refused "port in use on the host (first run)" prod "${PROD[@]}"
: > "$FAKE_STATE/listening"
mkdir -p "$R/etc/caddy/sites/otto"
printf 'app.example.test {\n\treverse_proxy 127.0.0.1:3010\n}\n' > "$R/etc/caddy/sites/otto/consultancy.caddy"
expect_refused "host already served by another Caddy site directory (old 'otto')" prod "${PROD[@]}"
mv "$R/etc/caddy/sites/otto/consultancy.caddy" "$WORK/otto.caddy"
rmdir "$R/etc/caddy/sites/otto"
expect_refused "changed value on a re-run (pilot APP_PORT)" pilot "${PILOT[@]}" APP_PORT=3005
expect_refused "two equal ports in one installation" prod "${PROD[@]}" VALKEY_PORT=15432
expect_refused "port below 1024" prod "${PROD[@]}" APP_PORT=80
expect_refused "bad host name" prod "${PROD[@]}" WEB_HOST='app.example.test;id'
expect_refused "web and api host equal" prod "${PROD[@]}" API_HOST=app.example.test
expect_refused "missing value (no S3_BUCKET)" prod "${PROD[@]}" S3_BUCKET=
expect_refused "reserved installation name 'deploy'" deploy "${PROD[@]}"
expect_refused "installation name with a path" ../x "${PROD[@]}"
expect_refused "malformed signing key" prod "${PROD[@]}" CMP_SIGNING_PUBKEY='ssh-rsa AAAA x'
cp "$R/etc/caddy/Caddyfile" "$WORK/Caddyfile.bak"
printf '{\n\tadmin 0.0.0.0:2019\n}\n' > "$R/etc/caddy/Caddyfile"
expect_refused "Caddy admin API moved off localhost (admin 0.0.0.0:2019)" prod "${PROD[@]}"
printf '{\n\tadmin unix//run/caddy-admin.sock\n}\n' > "$R/etc/caddy/Caddyfile"
expect_refused "Caddy admin API on a unix socket" prod "${PROD[@]}"
printf '{\n\tadmin off\n}\n' > "$R/etc/caddy/Caddyfile"
expect_refused "Caddy admin API off (breaks reload)" prod "${PROD[@]}"
printf '{\n\tadmin localhost:2019\n}\nimport sites/*/*.caddy\n' > "$R/etc/caddy/Caddyfile"
before_tree="$(tree_state)"
run_provision pilot
if [ "$RC" -eq 0 ]; then pass "explicit 'admin localhost:2019' is accepted"; else fail "admin localhost:2019: rc=$RC $OUT"; fi
cp "$WORK/Caddyfile.bak" "$R/etc/caddy/Caddyfile"

# A suffix of another host is not a collision (api.app.example.test vs app.example.test).
mkdir -p "$R/etc/caddy/sites/other"
printf 'api.app.example.test {\n}\n' > "$R/etc/caddy/sites/other/x.caddy"

# --- 4. a second installation with its own values ---------------------------------------
KEY="$(printf 'ssh-ed25519 %s prod-signing' "AAAAC3NzaC1lZDI1NTE5AAAAIBdyX9ZtWkq8xC3hJq0F1uYvJ6m0Yt5u0a1b2c3d4e5f")"
run_provision prod "${PROD[@]}" CMP_SIGNING_PUBKEY="$KEY"
prod_uid="$(grep '^cmp_prod:' "$R/etc/passwd" | cut -d: -f3)"
if [ "$RC" -eq 0 ] && grep -q "dport { 15432, 16379 } meta skuid != { 0, $prod_uid } drop" "$nftf" &&
  grep -q "dport { 15433, 16380 } meta skuid != { 0, $pilot_uid } drop" "$nftf"; then
  pass "second installation: provisioned; nftables now holds owner rules for both"
else
  fail "second installation: rc=$RC $OUT"
fi
if grep -qx "cmp-prod namespaces=\"cmp-prod\" $KEY" "$R/etc/cmp/allowed_signers"; then
  pass "signing key recorded for principal cmp-prod with namespace cmp-prod only"
else
  fail "allowed_signers: $(cat "$R/etc/cmp/allowed_signers")"
fi
if [ -f "$R/etc/sudoers.d/cmp-prod" ] && [ -f "$R/etc/sudoers.d/cmp-pilot" ] &&
  ! grep -q pilot "$R/etc/sudoers.d/cmp-prod"; then
  pass "one sudoers file per installation, no cross reference"
else
  fail "sudoers files"
fi

# --- 5. key audit -------------------------------------------------------------------------
mkdir -p "$R/etc/ssh/cmp_authorized_keys"
echo 'restrict,command="/usr/local/sbin/cmp-health" ssh-ed25519 AAAAops ops' > "$R/etc/ssh/cmp_authorized_keys/cmp_ops"
echo 'ssh-ed25519 AAAAdeploy unrestricted' > "$R/etc/ssh/cmp_authorized_keys/cmp_deploy"
run_provision pilot
if [ "$RC" -eq 3 ] && grep -q "AUDIT FAILED: a key in /etc/ssh/cmp_authorized_keys/cmp_deploy" <<< "$OUT" &&
  ! grep -q "cmp_authorized_keys/cmp_ops lacks" <<< "$OUT"; then
  pass "key audit: an unrestricted cmp_deploy key fails the run (exit 3); the restricted cmp_ops key passes"
else
  fail "key audit: rc=$RC $OUT"
fi
echo 'restrict,command="/usr/local/sbin/cmp-deploy-gate" ssh-ed25519 AAAAdeploy deploy' > "$R/etc/ssh/cmp_authorized_keys/cmp_deploy"
run_provision pilot
if [ "$RC" -eq 0 ]; then pass "key audit: restricted keys only, exit 0"; else fail "key audit clean: rc=$RC $OUT"; fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all provision.sh tests passed"
