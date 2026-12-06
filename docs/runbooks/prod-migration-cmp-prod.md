# Production migration: `otto_agent` → `cmp_prod` (AKK-543, F5)

One-time move of production from the single user `otto_agent` to the
per-installation model in `vps-deploy.md` (*Access model*). Run by Relay in
Murat's authorised maintenance window (AKK-550 step B), within the limits
recorded on AKK-549. Design: AKK-530 `fix-plan` §1 "Production migration".

**Principles**

- The old stack is **stopped, never deleted**, until the verification in step
  12 passes. Deleting its data needs AKK-549 item 5 and comes last (step 14).
- Only counts, states and file names go into the task record: no row content,
  no env values, no keys, no user ids.
- Every command marked `#root` needs the root grant (AKK-549 item 2). Commands
  marked `#otto` run as `otto_agent`, `#prod` as `cmp_prod` through
  `runuser` (helper below).
- Expected downtime 30–60 min (estimate: 1–2 h with checks).

```bash
# helper, as root: run a command as an installation user with its runtime dir
as() { local u="$1"; shift; runuser -u "$u" -- env XDG_RUNTIME_DIR=/run/user/$(id -u "$u") \
  DOCKER_HOST=unix:///run/user/$(id -u "$u")/docker.sock HOME=$(getent passwd "$u" | cut -d: -f6) \
  PATH=$(getent passwd "$u" | cut -d: -f6)/.local/bin:/usr/local/bin:/usr/bin:/bin "$@"; }
mkdir -p /root/cmp-migration && chmod 700 /root/cmp-migration
```

## 0. Before the window (no downtime)

1. AKK-541, AKK-542 and AKK-543 are merged; note the `master` sha you deploy.
2. AKK-549 authorisations are recorded (root, GitHub environments and key
   rotation, maintenance window + deploy; old-data deletion is separate).
3. Murat has created the GitHub environment **`production`** in both repos
   (required reviewer: Murat) with `CMP_INSTALLATION=prod`,
   `PUBLIC_WEB_HOST`, `PUBLIC_API_HOST`, `VPS_ENV_FILE`, `SMTP_*`,
   `DEPLOY_SIGNING_KEY` (new ed25519 key `cmp-prod`), a **new** `VPS_SSH_KEY`
   for `cmp_deploy`, `VPS_HOST`, `VPS_PORT`, `VPS_KNOWN_HOSTS` (required; the
   job fails without it), deployment branches limited to `master`, and in the
   frontend repo its `NEXT_PUBLIC_*` variables and `FRONTEND_PORT=3010`. The
   repository-level copies are deleted (`vps-deploy.md`, *GitHub settings*).
4. The prod IAM policies name only the prod bucket (`docs/runbooks/aws-installation-bucket.md`,
   *Check*). Record: yes/no per user.
5. Record (read-only): `free -m`, `df -h`, `sshd -T | grep -Ei '^(passwordauthentication|permitrootlogin)'`,
   unattended upgrades on (`systemctl is-enabled unattended-upgrades`,
   `apt-config dump | grep -i Unattended-Upgrade::`).
6. Check out the release sha on a trusted machine; you need `deploy/host`,
   `deploy/caddy` and `deploy/infra` from it (`provision.sh` installs the
   Caddy site template from `deploy/caddy`).

## 1. Start: stop the old application (downtime starts)

```bash
as otto_agent systemctl --user stop consultancy-backend.service consultancy-frontend.service   #root
as otto_agent systemctl --user stop consultancy-s3-deadletter-check.timer consultancy-backup.timer
```

## 2. Final backup and counts of the old database

```bash
as otto_agent systemctl --user start consultancy-backup.service                                #root
as otto_agent journalctl --user -u consultancy-backup.service -n 5 --no-pager   # "backup ok"
FINAL="$(ls -t /home/otto_agent/backups/consultancy/consultancy-*.dump | head -n 1)"; echo "$FINAL"
```

Row counts per table (numbers only) into a root-only file:

```bash
COUNTS_SQL="SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1"
as otto_agent docker exec consultancy-postgres psql -U consultancy -d consultancy -AtF ' ' -c "$COUNTS_SQL" > /root/cmp-migration/counts-old.txt   #root
wc -l /root/cmp-migration/counts-old.txt
```

## 3. Stop the old database and take the old site offline

```bash
as otto_agent docker compose --project-directory /home/otto_agent/apps/consultancy-infra \
  -f /home/otto_agent/apps/consultancy-infra/compose.yaml --env-file /home/otto_agent/apps/consultancy-infra/.env stop   #root
as otto_agent systemctl --user disable consultancy-backend.service consultancy-frontend.service \
  consultancy-s3-deadletter-check.timer consultancy-backup.timer
mv /etc/caddy/sites/otto/consultancy.caddy /root/cmp-migration/otto-consultancy.caddy
```

`stop`, not `down`: the containers and volumes stay. Ports 3001, 3010, 15432
and 16379 are now free (`ss -ltn`). In `/etc/caddy/Caddyfile`, replace the
`import sites/otto/*.caddy` line with `import sites/*/*.caddy` (keep a copy
in `/root/cmp-migration/`), make sure there is no `log` directive and no
`admin` option other than `admin localhost:2019` (provision.sh refuses any
other), then
`caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy`.

## 4. Provision `cmp_prod`

```bash
cd <copy of deploy/host from the release; deploy/caddy must sit next to it>                       #root
WEB_HOST=<prod web host> API_HOST=<prod api host> \
APP_PORT=3001 FRONTEND_PORT=3010 PG_PORT=15432 VALKEY_PORT=16379 \
S3_BUCKET=akkus-studio-consultancy-documents-prod \
CMP_SIGNING_PUBKEY="ssh-ed25519 AAAA… cmp-prod" \
bash provision.sh prod
```

Exit 2 means a collision; nothing was changed. Read the message (usually a
port still in use or a site file still in `sites/otto/`), fix it, re-run.

## 5. Keys for the shared users

```bash
install -m 644 -o root -g root /dev/stdin /etc/ssh/cmp_authorized_keys/cmp_deploy <<'EOF'      #root
restrict,command="/usr/local/sbin/cmp-deploy-gate" ssh-ed25519 AAAA…new deploy key… cmp_deploy
EOF
install -m 644 -o root -g root /dev/stdin /etc/ssh/cmp_authorized_keys/cmp_ops <<'EOF'
restrict,command="/usr/local/sbin/cmp-health" ssh-ed25519 AAAA…operator key… cmp_ops
EOF
bash provision.sh prod     # re-run: the key audit must pass (exit 0)
```

## 6. Move the server-side state into `cmp_prod`

```bash
install -d -o cmp_prod -g cmp_prod -m 700 /home/cmp_prod/apps/consultancy-infra                 #root
install -o cmp_prod -g cmp_prod -m 600 /home/otto_agent/apps/consultancy-infra/backup-s3.env \
  /home/cmp_prod/apps/consultancy-infra/backup-s3.env
grep -c '^BACKUP_S3_BUCKET=akkus-studio-consultancy-documents-prod$' /home/cmp_prod/apps/consultancy-infra/backup-s3.env   # 1
# Erasure ledger (AKK-542), if the old stack has one:
if [ -f /home/otto_agent/state/erasure-ledger.jsonl ]; then
  install -o cmp_prod -g cmp_prod -m 600 /home/otto_agent/state/erasure-ledger.jsonl /home/cmp_prod/state/erasure-ledger.jsonl
fi
install -o cmp_prod -g cmp_prod -m 600 "$FINAL" /home/cmp_prod/backups/consultancy/
```

The documents stay where they are: same bucket, same app key (in the
`production` environment's `VPS_ENV_FILE`). Valkey holds only socket.io
pub/sub state; nothing to move. Do not copy `.env`, `app.env` or the infra
`.env`: `cmp_prod` gets new database passwords.

## 7. Database stack of `cmp_prod`

```bash
cd <copy of deploy/infra from the release>                                                       #root
D=$(as cmp_prod mktemp -d) && cp -r . "$D/" && chown -R cmp_prod:cmp_prod "$D"
as cmp_prod bash "$D/install.sh"; rm -rf "$D"
```

It starts an empty Postgres and Valkey on 15432/16379 in `cmp_prod`'s rootless
Docker and runs one backup (of the empty database; harmless, expires after 14
days).

## 8. Restore the final dump

```bash
DUMP=/home/cmp_prod/backups/consultancy/$(basename "$FINAL")                                     #root
as cmp_prod sh -c "docker exec -i consultancy-postgres pg_restore -U consultancy -d consultancy --no-owner --clean --if-exists < '$DUMP'"
as cmp_prod docker exec consultancy-postgres psql -U consultancy -d consultancy -AtF ' ' -c "$COUNTS_SQL" > /root/cmp-migration/counts-new.txt
diff /root/cmp-migration/counts-old.txt /root/cmp-migration/counts-new.txt && echo "counts match"
```

Counts must match exactly. If not: stop, go to *Rollback*.

## 9. First signed deploys (Murat approves the `production` environment)

1. Frontend repo, *Deploy Frontend to VPS*, installation `production`, the
   release sha.
2. Backend repo, *Deploy to VPS*, installation `production`, the release sha.
   It backs up, applies any new migrations (AKK-541/542), starts the backend,
   writes `/etc/caddy/sites/prod/consultancy.caddy`, reloads Caddy, checks
   `https://<api host>/health` and enables the timers.

The site is public again from here.

## 10. Make sure the old stack cannot come back by itself

```bash
as otto_agent systemctl --user list-unit-files 'consultancy-*' --no-pager | grep enabled   # nothing  #root
as otto_agent docker ps --format '{{.Names}}'                                                # nothing
```

## 11. Remove the agents' access to the old user (AKK-550 step C prepares this)

Not part of this runbook's success criteria, but do not leave the window with
the old deploy key active: move `/home/otto_agent/.ssh/authorized_keys` to
`/root/cmp-migration/otto-authorized_keys` (step C then removes every agent
key from root and `otto_agent` and records the audit, item 1 test 9).

## 12. Verification (all must pass; record yes/no and counts only)

| # | Check | Command |
|---|---|---|
| 1 | API healthy | `curl -fsS https://<api host>/health` |
| 2 | Web answers | `curl -fsSI https://<web host>/ \| head -n 1` |
| 3 | Status line | `ssh -p 2003 cmp_ops@<vps>` → prod line with `"active_state":"active","health_http":200` |
| 4 | Backup as `cmp_prod` | `as cmp_prod systemctl --user start consultancy-backup.service` → `"s3_readback":"ok"` in the status line after the next snapshot |
| 5 | Loopback only | `ss -ltn \| grep -E ':(3001\|3010\|15432\|16379) '` → `127.0.0.1` only |
| 6 | Owner rules | `nft list table inet cmp_owner` shows the prod ports with `skuid != { 0, <cmp_prod uid> }` |
| 7 | Home and groups | `stat -c '%a %U' /home/cmp_prod` → `700 cmp_prod`; `id cmp_prod` has no `adm`/`systemd-journal` |
| 8 | No key for `cmp_prod` | `ls /home/cmp_prod/.ssh/authorized_keys` → no such file |
| 9 | sudo | `sudo -l -U cmp_ops` → nothing; `sudo -l -U cmp_deploy` → only the gate line; `sudo -l -U cmp_prod` → only `/usr/local/sbin/cmp-caddy-site prod` |
| 9b | Caddy config | `stat -c '%a %U:%G' /etc/caddy/sites/prod /etc/caddy/sites/prod/consultancy.caddy` → `755 root:root`, `644 root:root`; as `cmp_prod`: `curl -s --max-time 3 localhost:2019/config/` fails |
| 10 | Gate log | `journalctl -t cmp-deploy-gate -n 4` → `result=ok` for both deploys |
| 11 | hidepid | `findmnt -no OPTIONS /proc` contains `hidepid=invisible` |
| 12 | Counts | step 8 `diff` empty |

## Rollback (any failure before step 12 passes)

```bash
as cmp_prod systemctl --user stop consultancy-backend.service consultancy-frontend.service      #root
as cmp_prod docker compose --project-directory /home/cmp_prod/apps/consultancy-infra \
  -f /home/cmp_prod/apps/consultancy-infra/compose.yaml --env-file /home/cmp_prod/apps/consultancy-infra/.env stop
rm -f /etc/caddy/sites/prod/consultancy.caddy
cp /root/cmp-migration/otto-consultancy.caddy /etc/caddy/sites/otto/consultancy.caddy
cp /root/cmp-migration/Caddyfile /etc/caddy/Caddyfile   # if it was changed in step 3
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
as otto_agent docker compose --project-directory /home/otto_agent/apps/consultancy-infra \
  -f /home/otto_agent/apps/consultancy-infra/compose.yaml --env-file /home/otto_agent/apps/consultancy-infra/.env start
as otto_agent systemctl --user enable --now consultancy-backend.service consultancy-frontend.service \
  consultancy-s3-deadletter-check.timer consultancy-backup.timer
curl -fsS https://<api host>/health
```

The old database was only stopped, so nothing is lost **as long as the site
was not public on `cmp_prod`** (step 9). If it was, writes made on `cmp_prod`
since then are not in the old database: take a dump of `cmp_prod` first and
let Murat decide. Record the rollback and its reason in the decision-log.

## 13. Record

On AKK-550: start and end time, the release sha, the 12 checks (yes/no), the
`diff` result, the step 0 headroom and `sshd -T` lines. No content, no keys.

## 14. Old data (only with AKK-549 item 5, after step 12 passed)

```bash
as otto_agent docker compose --project-directory /home/otto_agent/apps/consultancy-infra \
  -f /home/otto_agent/apps/consultancy-infra/compose.yaml --env-file /home/otto_agent/apps/consultancy-infra/.env down --volumes   #root
rm -rf /home/otto_agent/apps/consultancy-* /home/otto_agent/backups/consultancy /home/otto_agent/state
rm -f /root/cmp-migration/counts-*.txt
loginctl disable-linger otto_agent
```

Removing the `otto_agent` user itself is a separate decision (it may run
other things). Record the deletion in the decision-log.
