#!/usr/bin/env bash
#
# provision.sh <inst>: set up (or re-check) one installation of the
# consultancy platform on the shared VPS (AKK-543; design AKK-530 `fix-plan`
# §1 and §4). Runs as ROOT, by Murat or under a recorded root grant. Idempotent:
# a second run with the same values changes nothing.
#
# Values come from the environment or, on a re-run, from the existing conf:
#   WEB_HOST, API_HOST              public host names (lower case)
#   APP_PORT, FRONTEND_PORT         loopback ports of backend and frontend
#   PG_PORT, VALKEY_PORT            loopback ports of this installation's own
#                                   Postgres and Valkey containers
#   S3_BUCKET                       this installation's bucket (backups and
#                                   ledger copies may go nowhere else)
#   MAX_BODY                        optional Caddy request body limit (2MB)
#   CMP_SIGNING_PUBKEY              optional "ssh-ed25519 AAAA..." public key of
#                                   this installation's deploy signing key
# Example:
#   WEB_HOST=app.pilot.example.com API_HOST=api.pilot.example.com \
#   APP_PORT=3002 FRONTEND_PORT=3011 PG_PORT=15433 VALKEY_PORT=16380 \
#   S3_BUCKET=example-pilot-bucket bash deploy/host/provision.sh pilot
#
# Before it changes anything it checks every value, and it stops with exit 2
# and NO change if a port or host name is already claimed by another
# installation's conf, by another Caddy site directory, or (first run) by a
# process listening on the port, or if the main Caddyfile moves Caddy's admin
# API anywhere but localhost:2019 (the nftables rule guards that port).
# A changed value on a re-run is refused too:
# edit the conf by hand and re-run, after checking the impact.
#
# What it does (each step is skipped when already in place):
#  1. users: cmp_<inst> (home 0700, no login shell, no authorized_keys, linger),
#     plus the shared cmp_deploy (deploy gate key) and cmp_ops (status key);
#     none of them in adm or systemd-journal;
#  2. /etc/cmp/installations/<inst>.conf (root, 0644) and /etc/cmp/allowed_signers;
#  3. /usr/local/sbin/cmp-deploy-gate, cmp-health and cmp-caddy-site, and the
#     Caddy site template /usr/local/share/cmp/consultancy.caddy (from
#     deploy/caddy/consultancy.caddy next to this folder);
#  4. /etc/caddy/sites/<inst>/ (root:root 0755: only root, through
#     cmp-caddy-site, writes the site file), Caddy's TLS storage 0700,
#     /var/lib/cmp-health/<inst>/;
#  5. /etc/sudoers.d/cmp-<inst> (gate -> cmp_<inst>; cmp_<inst> -> exactly
#     'cmp-caddy-site <inst>');
#  6. /etc/ssh/sshd_config.d/50-cmp.conf (keys of cmp_deploy/cmp_ops only from
#     root-owned /etc/ssh/cmp_authorized_keys/<user>; no key for cmp_<inst>);
#  7. nftables table inet cmp_owner: each installation's loopback ports accept
#     connections only from its own uid and root (and caddy, for the two app
#     ports); Caddy's admin API (127.0.0.1:2019) only from root and caddy;
#  8. /proc mounted with hidepid=invisible;
#  9. rootless Docker for cmp_<inst>.
# Then it audits the cmp_deploy / cmp_ops keys (every key must carry
# restrict,command=...). It installs no keys and touches no AWS or GitHub.
set -euo pipefail
umask 022
export LC_ALL=C

SRC="$(cd "$(dirname "$0")" && pwd)"
R=""
TEST=""
# Test mode (deploy/host/test/provision.test.sh): a non-root run with every
# path under CMP_PROVISION_TEST_ROOT and fake system commands on PATH.
if [ "$(id -u)" -ne 0 ]; then
  if [ -n "${CMP_PROVISION_TEST_ROOT:-}" ]; then
    TEST=1
    R="$CMP_PROVISION_TEST_ROOT"
  else
    echo "provision: run as root." >&2
    exit 1
  fi
fi

say() { echo "provision: $*"; }
die() {
  echo "provision: error: $*" >&2
  exit 1
}
refuse() {
  echo "provision: refused, nothing was changed: $*" >&2
  exit 2
}

[ "$#" -eq 1 ] || die "usage: provision.sh <inst>   (values in the environment, see the header)"
INST="$1"
[[ "$INST" =~ ^[a-z][a-z0-9]{0,15}$ ]] || refuse "installation name must be 1-16 of a-z0-9, starting with a letter"
case "$INST" in deploy | ops) refuse "'$INST' is reserved" ;; esac
OWNER="cmp_$INST"

CMP_ETC="$R/etc/cmp"
CONF_DIR="$CMP_ETC/installations"
CONF="$CONF_DIR/$INST.conf"
SITES="$R/etc/caddy/sites"
CADDY_DIR_REAL="/etc/caddy/sites/$INST"
HEALTH_ROOT="$R/var/lib/cmp-health"
SBIN="$R/usr/local/sbin"
SHARE="$R/usr/local/share/cmp"
TEMPLATE_SRC="$(cd "$SRC/.." && pwd)/caddy/consultancy.caddy"
SUDOERS="$R/etc/sudoers.d/cmp-$INST"
SSHD_DROPIN="$R/etc/ssh/sshd_config.d/50-cmp.conf"
KEYS_DIR="$R/etc/ssh/cmp_authorized_keys"
NFT_FILE="$R/etc/nftables.d/cmp-owner.nft"
NFT_MAIN="$R/etc/nftables.conf"
FSTAB="$R/etc/fstab"
LOGIND_DROPIN="$R/etc/systemd/system/systemd-logind.service.d/50-cmp-hidepid.conf"
PROC_GROUP="proc"

KEYS=(WEB_HOST API_HOST APP_PORT FRONTEND_PORT PG_PORT VALKEY_PORT S3_BUCKET MAX_BODY)
PORT_KEYS=(APP_PORT FRONTEND_PORT PG_PORT VALKEY_PORT)

conf_value() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

is_hostname() {
  [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]]
}
is_port() { [[ "$1" =~ ^[0-9]{4,5}$ ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]; }

# ============================================================================
# Phase 1: values (nothing is changed before phase 3)
# ============================================================================

declare -A V
CONF_EXISTS=""
[ -e "$CONF" ] && CONF_EXISTS=1
for key in "${KEYS[@]}"; do
  from_env="${!key:-}"
  from_conf=""
  if [ -n "$CONF_EXISTS" ]; then from_conf="$(conf_value "$CONF" "$key")"; fi
  if [ -n "$from_env" ] && [ -n "$from_conf" ] && [ "$from_env" != "$from_conf" ]; then
    refuse "$key=$from_env differs from $CONF ($from_conf); change the conf by hand if that is intended"
  fi
  V[$key]="${from_env:-$from_conf}"
done
V[MAX_BODY]="${V[MAX_BODY]:-2MB}"
if [ -n "$CONF_EXISTS" ] && [ "$(conf_value "$CONF" CMP_USER)" != "$OWNER" ]; then
  refuse "$CONF names another user than $OWNER"
fi

for key in WEB_HOST API_HOST; do
  is_hostname "${V[$key]}" || refuse "$key must be a lower-case host name (got '${V[$key]}')"
done
[ "${V[WEB_HOST]}" != "${V[API_HOST]}" ] || refuse "WEB_HOST and API_HOST must differ"
for key in "${PORT_KEYS[@]}"; do
  is_port "${V[$key]}" || refuse "$key must be a port number 1024-65535 (got '${V[$key]}')"
done
if [ "$(printf '%s\n' "${V[APP_PORT]}" "${V[FRONTEND_PORT]}" "${V[PG_PORT]}" "${V[VALKEY_PORT]}" | sort -u | wc -l)" -ne 4 ]; then
  refuse "APP_PORT, FRONTEND_PORT, PG_PORT and VALKEY_PORT must be four different ports"
fi
[[ "${V[S3_BUCKET]}" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || refuse "S3_BUCKET must be a bucket name (got '${V[S3_BUCKET]}')"
[[ "${V[MAX_BODY]}" =~ ^[0-9]{1,4}(KB|MB)$ ]] || refuse "MAX_BODY must look like 2MB or 512KB"
SIGNING_KEY="${CMP_SIGNING_PUBKEY:-}"
if [ -n "$SIGNING_KEY" ] && [[ ! "$SIGNING_KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/]+=*(\ [A-Za-z0-9@._-]+)?$ ]]; then
  refuse "CMP_SIGNING_PUBKEY must be one 'ssh-ed25519 AAAA... [comment]' line"
fi

# ============================================================================
# Phase 2: collisions and prerequisites (still nothing changed)
# ============================================================================

my_ports=" ${V[APP_PORT]} ${V[FRONTEND_PORT]} ${V[PG_PORT]} ${V[VALKEY_PORT]} "
for other in "$CONF_DIR"/*.conf; do
  [ -f "$other" ] || continue
  [ "$other" != "$CONF" ] || continue
  other_name="$(basename "$other" .conf)"
  for key in "${PORT_KEYS[@]}"; do
    port="$(conf_value "$other" "$key")"
    case "$my_ports" in
      *" $port "*) refuse "port $port is already claimed by installation '$other_name' ($key)" ;;
    esac
  done
  for key in WEB_HOST API_HOST; do
    host="$(conf_value "$other" "$key")"
    if [ "$host" = "${V[WEB_HOST]}" ] || [ "$host" = "${V[API_HOST]}" ]; then
      refuse "host $host is already claimed by installation '$other_name'"
    fi
  done
done

# Any other Caddy site directory (another installation, or the old
# single-installation 'otto' directory) that serves one of the hosts.
for dir in "$SITES"/*/; do
  [ -d "$dir" ] || continue
  [ "$(basename "$dir")" != "$INST" ] || continue
  for host in "${V[WEB_HOST]}" "${V[API_HOST]}"; do
    pattern="(^|[[:space:],])${host//./\\.}([[:space:],{:]|$)"
    if grep -rqE -- "$pattern" "$dir" 2> /dev/null; then
      refuse "host $host is already served by a Caddy site file in ${dir#"$R"}"
    fi
  done
done

# First run only: nothing may listen on the ports yet. On a re-run this
# installation's own services hold them.
if [ -z "$CONF_EXISTS" ]; then
  listening=" $({ ss -ltnH 2> /dev/null || true; } | awk '{print $4}' | sed -E 's/.*:([0-9]+)$/\1/' | sort -u | tr '\n' ' ') "
  for key in "${PORT_KEYS[@]}"; do
    case "$listening" in
      *" ${V[$key]} "*) refuse "port ${V[$key]} ($key) is already in use on this host" ;;
    esac
  done
fi

if [ -z "$TEST" ]; then
  for cmd in useradd usermod groupadd gpasswd getent loginctl runuser nft visudo sshd systemctl \
    mount findmnt ss ssh-keygen logger sudo caddy dockerd-rootless-setuptool.sh; do
    command -v "$cmd" > /dev/null || refuse "required command '$cmd' is not installed"
  done
  kernel="$(uname -r)"
  kmaj="${kernel%%.*}" krest="${kernel#*.}"
  kmin="${krest%%.*}"
  if [ "$kmaj" -lt 5 ] || { [ "$kmaj" -eq 5 ] && [ "$kmin" -lt 8 ]; }; then
    refuse "kernel $kernel is older than 5.8 (hidepid=invisible)"
  fi
  [ -f /etc/caddy/Caddyfile ] || refuse "/etc/caddy/Caddyfile not found"
fi
getent passwd caddy > /dev/null || refuse "the caddy user does not exist"
for f in cmp-deploy-gate cmp-health cmp-caddy-site; do
  [ -f "$SRC/$f" ] || refuse "$SRC/$f is missing: run provision.sh from a checkout of deploy/host"
done
[ -f "$TEMPLATE_SRC" ] || refuse "$TEMPLATE_SRC is missing: copy deploy/host AND deploy/caddy from the release"

# Caddy's admin API must stay on localhost:2019, where the nftables rule
# (step 7) lets only root and caddy connect (Aegis R1). Anything else (another
# address, a unix socket, 'off', which also breaks 'systemctl reload caddy')
# is refused.
if [ -f "$R/etc/caddy/Caddyfile" ]; then
  while IFS= read -r admin_line; do
    admin_value="$(awk '{print $2}' <<< "$admin_line")"
    case "$admin_value" in
      localhost:2019 | 127.0.0.1:2019) ;;
      *) refuse "the main Caddyfile sets 'admin ${admin_value}'; it must be absent or 'admin localhost:2019'" ;;
    esac
  done < <(grep -E '^[[:space:]]*admin([[:space:]]|$)' "$R/etc/caddy/Caddyfile" || true)
fi

say "checks passed for installation '$INST' (user $OWNER); applying."

# ============================================================================
# Phase 3: apply (idempotent)
# ============================================================================

# put_file <dest> <mode> <owner:group>: content from stdin; written only when
# it differs. Sets CHANGED=1 when it wrote.
CHANGED=""
put_file() {
  local dest="$1" mode="$2" owner="$3" tmp
  tmp="$(mktemp)"
  cat > "$tmp"
  mkdir -p "$(dirname "$dest")"
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"
  else
    cp "$tmp" "$dest.cmp-new"
    rm -f "$tmp"
    chmod "$mode" "$dest.cmp-new"
    chown "$owner" "$dest.cmp-new"
    mv -f "$dest.cmp-new" "$dest"
    say "wrote ${dest#"$R"}"
    CHANGED=1
  fi
  chmod "$mode" "$dest"
  chown "$owner" "$dest"
}

ensure_dir() { # ensure_dir <path> <mode> <owner:group>
  mkdir -p "$1"
  chmod "$2" "$1"
  chown "$3" "$1"
}

uid_of() { getent passwd "$1" | cut -d: -f3; }
home_of() { getent passwd "$1" | cut -d: -f6; }

# --- 1. users ------------------------------------------------------------------
if ! getent passwd "$OWNER" > /dev/null; then
  # No login shell: the user is reached only through sudo from the deploy
  # gate, or by root. useradd also allocates the subordinate uid/gid ranges
  # rootless Docker needs.
  useradd --create-home --home-dir "/home/$OWNER" --user-group --shell /usr/sbin/nologin \
    --comment "consultancy installation $INST" "$OWNER"
  say "created user $OWNER"
fi
OWNER_HOME="$R$(home_of "$OWNER")"
OWNER_UID="$(uid_of "$OWNER")"
ensure_dir "$OWNER_HOME" 700 "$OWNER:$OWNER"
grep -q "^$OWNER:" "$R/etc/subuid" 2> /dev/null || die "$OWNER has no range in /etc/subuid (rootless Docker); add one with usermod --add-subuids"
grep -q "^$OWNER:" "$R/etc/subgid" 2> /dev/null || die "$OWNER has no range in /etc/subgid (rootless Docker); add one with usermod --add-subgids"

# No SSH key for the installation user, ever (sshd also refuses one, step 6).
for f in "$OWNER_HOME/.ssh/authorized_keys" "$OWNER_HOME/.ssh/authorized_keys2"; do
  if [ -e "$f" ]; then
    rm -f "$f"
    say "removed ${f#"$R"}"
  fi
done

for shared in cmp_deploy cmp_ops; do
  if ! getent passwd "$shared" > /dev/null; then
    # A real shell: sshd runs the forced command through it. Keys come only
    # from the root-owned file in step 6, never from the home.
    useradd --system --create-home --home-dir "/var/lib/$shared" --user-group --shell /bin/sh \
      --comment "consultancy $shared (forced command only)" "$shared"
    say "created user $shared"
  fi
  ensure_dir "$R$(home_of "$shared")" 750 "root:$shared"
done

# Journal and admin groups would show other users' logs.
for u in "$OWNER" cmp_deploy cmp_ops; do
  for g in adm systemd-journal; do
    members="$(getent group "$g" | cut -d: -f4)"
    case ",$members," in
      *",$u,"*)
        gpasswd -d "$u" "$g" > /dev/null
        say "removed $u from group $g"
        ;;
    esac
  done
done

loginctl enable-linger "$OWNER"

for d in apps state backups; do
  ensure_dir "$OWNER_HOME/$d" 700 "$OWNER:$OWNER"
done

# --- 2. conf and allowed signers -----------------------------------------------
ensure_dir "$CMP_ETC" 755 root:root
ensure_dir "$CONF_DIR" 755 root:root
put_file "$CONF" 644 root:root <<EOF
# Installation '$INST' (AKK-543). Written by deploy/host/provision.sh; read as
# data by cmp-deploy-gate, remote-release.sh, install.sh and consultancy-backup.
# Root-owned: the installation user can read it, not change it.
CMP_USER=$OWNER
WEB_HOST=${V[WEB_HOST]}
API_HOST=${V[API_HOST]}
APP_PORT=${V[APP_PORT]}
FRONTEND_PORT=${V[FRONTEND_PORT]}
PG_PORT=${V[PG_PORT]}
VALKEY_PORT=${V[VALKEY_PORT]}
S3_BUCKET=${V[S3_BUCKET]}
CADDY_DIR=$CADDY_DIR_REAL
MAX_BODY=${V[MAX_BODY]}
EOF

SIGNERS="$CMP_ETC/allowed_signers"
{
  if [ -f "$SIGNERS" ]; then grep -v "^cmp-$INST " "$SIGNERS" || true; fi
  if [ -n "$SIGNING_KEY" ]; then
    printf 'cmp-%s namespaces="cmp-%s" %s\n' "$INST" "$INST" "$SIGNING_KEY"
  elif [ -f "$SIGNERS" ]; then
    grep "^cmp-$INST " "$SIGNERS" || true
  fi
} | put_file "$SIGNERS" 644 root:root
grep -q "^cmp-$INST " "$SIGNERS" || say "NOTE: no signing key for cmp-$INST in /etc/cmp/allowed_signers yet; deploys are rejected until CMP_SIGNING_PUBKEY is provisioned"

# --- 3. gate and health commands ----------------------------------------------
put_file "$SBIN/cmp-deploy-gate" 755 root:root < "$SRC/cmp-deploy-gate"
put_file "$SBIN/cmp-health" 755 root:root < "$SRC/cmp-health"
put_file "$SBIN/cmp-caddy-site" 755 root:root < "$SRC/cmp-caddy-site"
ensure_dir "$SHARE" 755 root:root
put_file "$SHARE/consultancy.caddy" 644 root:root < "$TEMPLATE_SRC"

# --- 4. Caddy and health directories ------------------------------------------
ensure_dir "$SITES" 755 root:root
# Root-owned: code running as the installation user cannot write Caddy config
# (Aegis R2); cmp-caddy-site renders it from root-owned inputs.
ensure_dir "$SITES/$INST" 755 root:root
caddy_storage="$R/var/lib/caddy/.local/share/caddy"
if [ -d "$caddy_storage" ]; then
  chmod 700 "$caddy_storage"
  chown caddy:caddy "$caddy_storage"
fi
ensure_dir "$HEALTH_ROOT" 755 root:root
ensure_dir "$HEALTH_ROOT/$INST" 755 "$OWNER:$OWNER"
if [ -f "$R/etc/caddy/Caddyfile" ] && ! grep -qE '^[[:space:]]*import[[:space:]]+(/etc/caddy/)?sites/\*/\*\.caddy' "$R/etc/caddy/Caddyfile"; then
  say "NOTE: /etc/caddy/Caddyfile does not 'import sites/*/*.caddy' yet; add it once (docs/runbooks/vps-deploy.md)"
fi
if [ -f "$R/etc/caddy/Caddyfile" ] && grep -qE '^[[:space:]]*log([[:space:]]|$)' "$R/etc/caddy/Caddyfile"; then
  say "WARNING: /etc/caddy/Caddyfile has a 'log' directive; shared Caddy must write no access log (Aegis F6.2)"
fi

# --- 5. sudoers ----------------------------------------------------------------
sudo_tmp="$(mktemp)"
cat > "$sudo_tmp" <<EOF
# Installation '$INST' (AKK-543). Written by deploy/host/provision.sh.
# The deploy gate hands a verified release to the installation user; the
# installation user may have root render its own Caddy site from root-owned
# inputs (exact argument, nothing else).
cmp_deploy ALL=($OWNER) NOPASSWD: /usr/local/sbin/cmp-deploy-gate apply $INST *
$OWNER ALL=(root) NOPASSWD: /usr/local/sbin/cmp-caddy-site $INST
EOF
visudo -cqf "$sudo_tmp" > /dev/null || {
  rm -f "$sudo_tmp"
  die "visudo rejected the sudoers fragment"
}
put_file "$SUDOERS" 440 root:root < "$sudo_tmp"
rm -f "$sudo_tmp"

# --- 6. sshd -------------------------------------------------------------------
ensure_dir "$KEYS_DIR" 755 root:root
CHANGED=""
put_file "$SSHD_DROPIN" 644 root:root <<'EOF'
# Consultancy installations (AKK-543, F5). Written by deploy/host/provision.sh.
# cmp_deploy and cmp_ops: keys only from root-owned files, each key with
# restrict,command="..." (cmp-deploy-gate / cmp-health).
Match User cmp_deploy,cmp_ops
	AuthorizedKeysFile /etc/ssh/cmp_authorized_keys/%u
	PasswordAuthentication no
	KbdInteractiveAuthentication no
	DisableForwarding yes
	PermitTTY no
# Installation users cmp_<inst>: no SSH login at all.
Match User cmp_*,!cmp_deploy,!cmp_ops
	AuthorizedKeysFile none
	PasswordAuthentication no
	KbdInteractiveAuthentication no
Match all
EOF
if [ -n "$CHANGED" ]; then
  if ! sshd -t; then
    rm -f "$SSHD_DROPIN"
    die "sshd -t failed with the new drop-in; it was removed again"
  fi
  systemctl reload ssh 2> /dev/null || systemctl reload sshd
  say "sshd reloaded"
fi

# --- 7. nftables: loopback ports for their owner only ---------------------------
caddy_uid="$(uid_of caddy)"
nft_tmp="$(mktemp)"
{
  echo "# Consultancy installations (AKK-543). Generated by deploy/host/provision.sh"
  echo "# from /etc/cmp/installations/*.conf; do not edit by hand."
  echo "table inet cmp_owner"
  echo "delete table inet cmp_owner"
  echo "table inet cmp_owner {"
  echo "	chain output {"
  echo "		type filter hook output priority 0; policy accept;"
  echo "		# Caddy admin API: only root and caddy (systemctl reload caddy runs as caddy)"
  echo "		ip daddr 127.0.0.1 tcp dport 2019 meta skuid != { 0, $caddy_uid } drop"
  echo "		ip6 daddr ::1 tcp dport 2019 meta skuid != { 0, $caddy_uid } drop"
  for c in "$CONF_DIR"/*.conf; do
    [ -f "$c" ] || continue
    name="$(basename "$c" .conf)"
    u="$(conf_value "$c" CMP_USER)"
    uid="$(uid_of "$u")"
    [ -n "$uid" ] || die "user $u of installation $name does not exist"
    db="$(conf_value "$c" PG_PORT), $(conf_value "$c" VALKEY_PORT)"
    app="$(conf_value "$c" APP_PORT), $(conf_value "$c" FRONTEND_PORT)"
    echo "		# $name: database and cache only for $u (uid $uid) and root"
    echo "		ip daddr 127.0.0.1 tcp dport { $db } meta skuid != { 0, $uid } drop"
    echo "		ip6 daddr ::1 tcp dport { $db } meta skuid != { 0, $uid } drop"
    echo "		# $name: backend and frontend also for caddy (uid $caddy_uid)"
    echo "		ip daddr 127.0.0.1 tcp dport { $app } meta skuid != { 0, $uid, $caddy_uid } drop"
    echo "		ip6 daddr ::1 tcp dport { $app } meta skuid != { 0, $uid, $caddy_uid } drop"
  done
  echo "	}"
  echo "}"
} > "$nft_tmp"
nft -c -f "$nft_tmp" || {
  rm -f "$nft_tmp"
  die "nft rejected the generated rules"
}
put_file "$NFT_FILE" 644 root:root < "$nft_tmp"
rm -f "$nft_tmp"
nft -f "$NFT_FILE"
if [ -f "$NFT_MAIN" ] && ! grep -qF "include \"/etc/nftables.d/cmp-owner.nft\"" "$NFT_MAIN"; then
  { cat "$NFT_MAIN"; echo 'include "/etc/nftables.d/cmp-owner.nft"'; } | put_file "$NFT_MAIN" 755 root:root
fi
systemctl enable nftables.service > /dev/null 2>&1 || say "NOTE: could not enable nftables.service; the rules are live but not loaded at boot"

# --- 8. /proc hidepid ------------------------------------------------------------
getent group "$PROC_GROUP" > /dev/null || groupadd --system "$PROC_GROUP"
proc_opts="defaults,hidepid=invisible,gid=$PROC_GROUP"
fstab_tmp="$(mktemp)"
if [ -f "$FSTAB" ] && grep -qE '^[^#]*[[:space:]]/proc[[:space:]]' "$FSTAB"; then
  awk -v opts="$proc_opts" '!/^[[:space:]]*#/ && $2 == "/proc" { print "proc /proc proc " opts " 0 0"; next } { print }' "$FSTAB" > "$fstab_tmp"
else
  { if [ -f "$FSTAB" ]; then cat "$FSTAB"; fi; echo "proc /proc proc $proc_opts 0 0"; } > "$fstab_tmp"
fi
put_file "$FSTAB" 644 root:root < "$fstab_tmp"
rm -f "$fstab_tmp"
# logind must still see every process to manage sessions.
CHANGED=""
put_file "$LOGIND_DROPIN" 644 root:root <<EOF
# /proc is mounted with hidepid=invisible,gid=$PROC_GROUP (AKK-543).
[Service]
SupplementaryGroups=$PROC_GROUP
EOF
if [ -n "$CHANGED" ]; then
  systemctl daemon-reload
  systemctl restart systemd-logind
fi
if ! grep -qE 'hidepid=(invisible|2)' <<< "$(findmnt -no OPTIONS /proc)"; then
  mount -o "remount,hidepid=invisible,gid=$PROC_GROUP" /proc
  say "remounted /proc with hidepid=invisible"
fi

# --- 9. rootless Docker ----------------------------------------------------------
if [ ! -f "$OWNER_HOME/.config/systemd/user/docker.service" ]; then
  runtime="/run/user/$OWNER_UID"
  if [ -z "$TEST" ]; then
    for _ in $(seq 1 20); do
      [ -d "$runtime" ] && break
      sleep 0.5
    done
    [ -d "$runtime" ] || die "$runtime did not appear after enable-linger"
  fi
  runuser -u "$OWNER" -- env HOME="$(home_of "$OWNER")" XDG_RUNTIME_DIR="$runtime" \
    PATH=/usr/local/bin:/usr/bin:/bin dockerd-rootless-setuptool.sh install
  say "rootless Docker installed for $OWNER"
fi

# --- audit -------------------------------------------------------------------------
audit_fail=0
for pair in "cmp_deploy:/usr/local/sbin/cmp-deploy-gate" "cmp_ops:/usr/local/sbin/cmp-health"; do
  u="${pair%%:*}" cmd="${pair#*:}"
  f="$KEYS_DIR/$u"
  if [ ! -s "$f" ]; then
    say "NOTE: no key for $u yet (${f#"$R"}, root:root 0644)"
    continue
  fi
  while IFS= read -r line; do
    case "$line" in "" | \#*) continue ;; esac
    case "$line" in
      "restrict,command=\"$cmd\" "*) ;;
      *)
        echo "provision: AUDIT FAILED: a key in ${f#"$R"} lacks 'restrict,command=\"$cmd\"'" >&2
        audit_fail=1
        ;;
    esac
  done < "$f"
done

say "installation '$INST' provisioned: user $OWNER (uid $OWNER_UID), ports ${V[APP_PORT]}/${V[FRONTEND_PORT]}/${V[PG_PORT]}/${V[VALKEY_PORT]}, hosts ${V[WEB_HOST]} ${V[API_HOST]}."
if [ "$audit_fail" -ne 0 ]; then
  exit 3
fi
