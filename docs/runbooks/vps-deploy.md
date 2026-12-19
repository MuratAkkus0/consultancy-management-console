# VPS deploy (one OS user per installation)

How the consultancy backend, frontend, database and cache run on the company
VPS, and how to provision, deploy, roll back and restore them. Decisions:
AKK-221 / AKK-193 `decision-log`; access separation and the second
installation: AKK-543 (design AKK-530 `fix-plan` §1 and §4).

## Current state (AKK-1017): otto_agent flow, two installations

**The AKK-543 layout below (cmp_<inst> users, deploy gate, /etc/cmp) was never
provisioned on the host.** Both repositories deploy the way they did before
AKK-543 (owner direction on AKK-684): the runner connects as `otto_agent` with
the repository secrets `VPS_HOST` / `VPS_SSH_KEY` (pinned `VPS_KNOWN_HOSTS`) and
streams `deploy/remote-release.sh <sha> <web> <api> <prod|demo>`. Only commits
on master are deployed. The AKK-543 sections stay as the design for later.

| | `prod` (workflow input `production`) | `demo` (input `demo`) |
|---|---|---|
| hosts | `app.akkusstudio.com`, `api.akkusstudio.com` | `demo.akkusstudio.com`, `demo-api.akkusstudio.com` |
| dirs (otto_agent) | `~/apps/consultancy-{backend,frontend,infra}` | `~/apps/demo-{backend,frontend,infra}` |
| units | `consultancy-*.service/.timer` | `demo-*` (rendered from the same units, `MemoryMax=512M`) |
| backend / frontend port | 3001 / 3010 | 3040 / 3041 |
| Postgres / Valkey | `consultancy-postgres` 15432 / `consultancy-valkey` 16379 | `demo-postgres` 15440 / `demo-valkey` 16390 (mem caps 384m / 96m) |
| Caddy file | `/etc/caddy/sites/otto/consultancy.caddy` | `/etc/caddy/sites/otto/demo.caddy` |
| state | `~/state` | `~/state/demo` |
| pre-migration backup | `consultancy-backup.service` (local + S3) | local `pg_dump` to `~/backups/demo` (last 5) |
| settings | repository secrets / variables | GitHub environment `demo`: secret `VPS_ENV_FILE` (own `BETTER_AUTH_SECRET`, `PASSPORT_ENC_KEY`, `APP_DEFAULT_LANGUAGE=de`, `RETENTION_JOB_ENABLED=false`), variables `CMP_INSTALLATION=demo`, `PUBLIC_WEB_HOST`, `PUBLIC_API_HOST` |

Demo guards (a `demo` environment that lacks a value falls back to the
production repository value, so each one is checked; `deploy/demo-guard.sh`,
tested in `deploy/test/workflow-guards.test.sh`, Aegis AKK-1022):

- `CMP_INSTALLATION` must be `demo`.
- The hosts must be exactly `demo.akkusstudio.com` and
  `demo-api.akkusstudio.com` (no `demo.*` prefix match).
- `VPS_ENV_FILE` must set `APP_WEB_HOST=demo.akkusstudio.com` and hold no
  cloud credential: every `AWS_*` / `S3_*` / `FIRM_S3_*` key with `KEY`,
  `SECRET`, `TOKEN`, `PASSWORD`, `ROLE_ARN` or `EXTERNAL_ID` in its name must
  be empty or the placeholder `demo-no-s3` (the schema requires
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`; upload is off).
  `AWS_PROFILE`, `AWS_SHARED_CREDENTIALS_FILE` and
  `AWS_CONTAINER_CREDENTIALS_*` are not checked: otto_agent holds no AWS
  credential files or role (no `~/.aws`, no `AWS_*` in the login or
  `systemctl --user` environment, no instance metadata endpoint; checked
  2026-12-16). Check this again before the first demo deploy.
  Checked before upload and again on the host; only key names are logged.
- `~/apps/demo-infra/app.env` (wins over `.env`) must set `DATABASE_URL` to
  `postgresql://…@127.0.0.1:15440/<db>` and `AWS_REDIS_URL` to
  `redis://…@127.0.0.1:16390`, without a query string, and its own `APP_PORT`
  (not 3001). `install-demo.sh` writes exactly that.
- The GitHub environments `demo` and `production` only accept deployments
  from `master` (deployment branch policy), so a workflow copy on another
  branch cannot read their secrets. Residual risk: `VPS_SSH_KEY` / `VPS_HOST`
  are repository secrets, so anyone with write access could reach otto_agent
  through a modified workflow; accepted while Murat is the only collaborator.

Demo mail: the demo uses the same Brevo SMTP key as production (repository
secrets `SMTP_USER` / `SMTP_PASS`) but sends as `no-reply-demo@akkusstudio.com`,
so its mail is distinguishable (Aegis AKK-1022). **Rotation list:** the shared
Brevo SMTP key is on it; rotate it in Brevo, update `SMTP_USER` / `SMTP_PASS`,
then redeploy both installations (production and demo).

Demo infra: Valkey runs with `--maxmemory 64mb` inside its 96m container cap
(production: 256mb); `install-demo.sh` also refuses to run while ports
15440, 16390, 3040 or 3041 are held by anything but the demo itself.

Demo, first time: `bash deploy/infra/install-demo.sh` as otto_agent (from a
checkout of master), then run both deploy workflows with `installation=demo`,
backend first. Demo data is synthetic only; document upload stays off (no S3
bucket of its own).

Demo removal: `systemctl --user disable --now demo-backend.service
demo-frontend.service demo-s3-deadletter-check.timer demo-storage-check.timer`,
`rm /etc/caddy/sites/otto/demo.caddy`, `caddy validate --config
/etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy`, then
`docker compose -p demo-infra down -v` and delete the two DNS records.

## Access model (AKK-543, F5)

Several installations (`prod`, `pilot`, …) share the host. Each one runs as its
own unprivileged user, and nobody who operates the host through an agent key
can read an installation's data.

| OS user | Owns / can do | SSH |
|---|---|---|
| `cmp_<inst>` (one per installation) | its releases, systemd user units, rootless Docker with its own Postgres + Valkey, every env file, the dumps and the erasure ledger. Home mode 700, linger on, no login shell | **none**: no `authorized_keys`, and sshd refuses keys for `cmp_*` (`/etc/ssh/sshd_config.d/50-cmp.conf`). Reached only through the deploy gate, or by root |
| `cmp_deploy` (shared) | nothing in any `cmp_<inst>` home | one key in `/etc/ssh/cmp_authorized_keys/cmp_deploy` (root-owned): `restrict,command="/usr/local/sbin/cmp-deploy-gate" ssh-ed25519 …` |
| `cmp_ops` (shared) | reads `/var/lib/cmp-health/<inst>/status.json` | operator key(s) in `/etc/ssh/cmp_authorized_keys/cmp_ops`: `restrict,command="/usr/local/sbin/cmp-health" ssh-ed25519 …` |
| root | Murat only (and the hoster) | Murat's key; **no agent keys** |

- **Deploy gate** (`deploy/host/cmp-deploy-gate`): accepts only
  `release <inst> <component> <40-hex sha> <web-host> <api-host>`, checks the
  host names against the root-owned `/etc/cmp/installations/<inst>.conf`,
  verifies the release's detached signature with
  `ssh-keygen -Y verify -n cmp-<inst>` against `/etc/cmp/allowed_signers`
  (one key per installation, so a pilot artefact never deploys to prod),
  rejects absolute paths, `..`, hard links and symlinks that leave the release,
  then hands the release to `cmp_<inst>` through one sudoers line and runs that
  release's own deploy script. It logs installation, sha and result to journald:
  `journalctl -t cmp-deploy-gate`. Exit codes: 0 deployed, 2 rejected (nothing
  unpacked), 3 the release's deploy script failed (it rolled back itself).
- **Status** (`deploy/host/cmp-health`): `ssh cmp_ops@<host>` prints one JSON
  line per installation and nothing else, whatever command is sent. A line is
  printed only if it matches the fixed schema exactly; anything else prints
  `{"schema":1,"installation":"<inst>","error":"invalid"}`. Schema (written
  every 5 min by `cmp-health-snapshot.timer` of each installation,
  `deploy/health-snapshot.sh`):

  ```json
  {"schema":1,"installation":"pilot","generated_at":"2026-12-06T12:00:00Z",
   "release_sha":"<40 hex>|null",
   "backend":{"active_state":"active","health_http":200,"deadletter_check_failed":false},
   "deadletter_alerts_24h":0,
   "storage_state":"ok|degraded|revoked|unknown","storage_alerts_24h":0,
   "last_backup":{"at":"2026-12-06T03:31:02Z|null","size_bytes":123456,"s3_readback":"ok|failed|unknown"},
   "local_dumps":14,"disk_used_pct":41}
  ```

  No env content, log line, SQL or personal data can be in it.
- **Caddy config is root's** (Aegis R2): `/etc/caddy/sites/<inst>/` is
  `root:root 0755`. A deploy asks for the site with
  `sudo -n /usr/local/sbin/cmp-caddy-site <inst>` (the only sudo right of
  `cmp_<inst>`, exact argument). The helper renders the file from the
  root-owned conf and the root-owned template
  `/usr/local/share/cmp/consultancy.caddy`, runs `caddy validate`, reloads and
  restores the previous file on failure. Code running as an installation user
  therefore cannot add a log, serve Caddy's TLS storage or proxy to another
  installation. A change to `deploy/caddy/consultancy.caddy` goes live only
  when root re-runs `provision.sh`. The API host answers 404 for
  `/health/storage` (AKK-837); the route is only for the host's own curl to
  `127.0.0.1:APP_PORT`. The live `otto_agent` site
  (`/etc/caddy/sites/otto/consultancy.caddy`) is a hand-kept
  `reverse_proxy` and needs the same `@health_storage` block at the next prod
  deploy (Relay).
- **Caddy's admin API** (`localhost:2019`, unauthenticated) accepts
  connections only from root and the caddy user (nftables, Aegis R1); the main
  Caddyfile must not move it (`provision.sh` refuses any `admin` other than
  `localhost:2019`).
- **Restores, data-level debugging and anything inside a `cmp_<inst>` home are
  Murat-only** (root), or break-glass under a recorded, time-limited grant.
  Agents have no path to them.
- The same kernel serves every installation: separation is by Unix user, not
  by VM. Unattended security updates must stay on.
- Moving production from the old single user `otto_agent` to `cmp_prod` is a
  one-time step: `docs/runbooks/prod-migration-cmp-prod.md`. Until it is done,
  the deploy workflows (which go through the gate) cannot deploy production.

## Layout (per installation)

`~` is the installation user's home, `/home/cmp_<inst>`. Root works in it with
`runuser -u cmp_<inst> -- …` (see *Working as an installation user*).

| What | Where | Port (127.0.0.1 only) |
|---|---|---|
| Backend | `~/apps/consultancy-backend/{releases/<sha>,current,shared/.env}`, unit `consultancy-backend.service` | `APP_PORT` from the conf |
| Frontend | `~/apps/consultancy-frontend/{releases/<sha>,current,shared/.env}`, unit `consultancy-frontend.service` | `FRONTEND_PORT` from the conf |
| Postgres 18 | container `consultancy-postgres` in this user's rootless Docker, volume `consultancy-infra_pgdata` | `PG_PORT` from the conf |
| Valkey 8 | container `consultancy-valkey`, volume `consultancy-infra_valkeydata` | `VALKEY_PORT` from the conf |
| Infra config | `~/apps/consultancy-infra/{compose.yaml,.env,app.env,backup-s3.env,consultancy-backup}` | |
| Backups | `~/backups/consultancy/consultancy-<UTC stamp>.dump` (14 days), copied to `s3://<this installation's bucket>/backups/postgres/` (14 days) | |
| Erasure ledger | `~/state/erasure-ledger.jsonl` (mode 600, dir 700; outside the dump folder), copied to `s3://<this installation's bucket>/ledger/<dump name>.jsonl` (30 days). See *Erasure ledger* | |
| Alert marker files | `~/.local/state/consultancy/{backup-failures,s3-deadletter-alerts}.log` | |
| Status file | `/var/lib/cmp-health/<inst>/status.json` (written by this user, read by `cmp_ops`) | |
| Caddy site | `/etc/caddy/sites/<inst>/consultancy.caddy`, rendered by root (`cmp-caddy-site <inst>`) from `/usr/local/share/cmp/consultancy.caddy` (installed by `provision.sh` from `deploy/caddy/consultancy.caddy`); directory and file `root:root` | 80/443 |
| Installation conf | `/etc/cmp/installations/<inst>.conf` (root, 0644): user, host names, the four ports, bucket, Caddy directory, body limit | |

Today's values (the conf is the source of truth):

| | `prod` | `pilot` |
|---|---|---|
| user | `cmp_prod` | `cmp_pilot` |
| APP / FRONTEND / PG / VALKEY port | 3001 / 3010 / 15432 / 16379 | 3002 / 3011 / 15433 / 16380 (suggested) |
| GitHub environment | `production` | `pilot` |

Each loopback port accepts connections only from its owner's uid and root
(and, for the two app ports, Caddy): nftables table `inet cmp_owner`,
`/etc/nftables.d/cmp-owner.nft`, generated by `provision.sh`. Every
installation has its own Postgres and Valkey containers and passwords; there is
no shared database instance. `/proc` is mounted with `hidepid=invisible`, and no
`cmp_*` user is in `adm` or `systemd-journal`, so users see neither each
other's processes nor each other's logs.

User units live in `~/.config/systemd/user/`. Use `systemctl --user ...` and
`journalctl --user -u <unit>` as that user.

### Working as an installation user (root only)

```bash
u=cmp_pilot
sudo runuser -u "$u" -- env XDG_RUNTIME_DIR=/run/user/$(id -u "$u") \
  DOCKER_HOST=unix:///run/user/$(id -u "$u")/docker.sock bash -c 'cd && systemctl --user status consultancy-backend.service'
```

Every command in the rest of this runbook that starts with `systemctl --user`,
`journalctl --user`, `docker` or `~/` runs this way.

### Environment files

| File | Source | Holds |
|---|---|---|
| `~/apps/consultancy-backend/shared/.env` | the `VPS_ENV_FILE` secret of the installation's GitHub environment plus the SMTP block (see below), inside the signed release; rewritten on every deploy | app settings, auth secret, app IAM key, SMTP |
| `~/apps/consultancy-infra/.env` | generated once by `deploy/infra/install.sh` | `POSTGRES_PASSWORD`, `VALKEY_PASSWORD` |
| `~/apps/consultancy-infra/app.env` | written by `deploy/infra/install.sh` from the file above and the conf | `DATABASE_URL`, `AWS_REDIS_URL`, `APP_PORT` |
| `~/apps/consultancy-infra/backup-s3.env` | placed by root once (see *Off-host copy*), owned by `cmp_<inst>`; `install.sh` refuses to run without it | backup IAM user key of **this** installation, `BACKUP_S3_BUCKET` (must equal `S3_BUCKET` in the conf), `BACKUP_S3_REGION`, `BACKUP_S3_PREFIX` |

The backend units load `shared/.env` first and `app.env` second, so the two
database keys and the port always come from the server. An `APP_PORT` in
`VPS_ENV_FILE` that differs from the conf stops the deploy. The database
passwords never leave the host. All four files are mode 600. Never print them.

## GitHub settings (per environment)

Both repositories deploy with `workflow_dispatch` and an `installation` input
(`production` or `pilot`); the job runs in the GitHub environment of that name
and in concurrency group `deploy-vps-<installation>`. Each environment has
**Murat as required reviewer**, so neither the signing key nor `VPS_ENV_FILE`
can be read by a job he has not approved.

Backend repo, per environment (`production`, `pilot`):

| Name | Kind | Value |
|---|---|---|
| `CMP_INSTALLATION` | variable | `prod` / `pilot` (the workflow checks it, to prove the environment's settings were loaded) |
| `PUBLIC_WEB_HOST` / `PUBLIC_API_HOST` | variables | the installation's host names, lower case; must equal `WEB_HOST` / `API_HOST` in its conf |
| `VPS_ENV_FILE` | secret | the app `.env` of this installation (its own app IAM key and bucket); no `DATABASE_URL`/`AWS_REDIS_URL`/`APP_PORT` needed |
| `DEPLOY_SIGNING_KEY` | secret | the private ed25519 signing key of this installation (`ssh-keygen -t ed25519 -f cmp-<inst>-signing -C cmp-<inst>`); its public half is in `/etc/cmp/allowed_signers` as `cmp-<inst> namespaces="cmp-<inst>" ssh-ed25519 …` |
| `SMTP_USER` / `SMTP_PASS` | secrets (optional) | Brevo SMTP login and SMTP key. When both are set, the deploy appends `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_FROM=no-reply@akkusstudio.com` and the two secrets to `shared/.env`, replacing any `SMTP_*` lines from `VPS_ENV_FILE`. With either one missing, email stays disabled and the app still boots. Values may only contain `A-Z a-z 0-9 @ . _ + = / : -`. |
| `VPS_HOST` | secret | the VPS address |
| `VPS_SSH_KEY` | secret | the `cmp_deploy` private key (its public half carries `restrict,command="/usr/local/sbin/cmp-deploy-gate"`) |
| `VPS_PORT` | variable | `2003` |
| `VPS_KNOWN_HOSTS` | variable (**required**) | the server's `[host]:2003 ssh-ed25519 ...` line(s). The job fails without it: the host key is pinned, never trusted on first use (Aegis R4) |
| `VPS_USER` | variable (optional) | default `cmp_deploy` |

**Deployment branches:** set each environment to allow deployments from
`master` only. The workflow also refuses to sign a commit that is not on
`master` (`git merge-base --is-ancestor HEAD origin/master`, before
`Sign release`; Aegis R3), because `ref` is free input and the environment's
branch rule only looks at the branch the workflow runs from.

**Delete the repository-level copies** of `VPS_ENV_FILE`, `VPS_SSH_KEY`,
`SMTP_*` and `PUBLIC_*_HOST` once the environments exist: GitHub falls back to
a repository secret when an environment lacks one, which would bypass the
required reviewer. `VPS_APP_ROOT` is no longer used.

The frontend repo has the same `installation` input, the same environments and
the same `CMP_INSTALLATION`, `PUBLIC_WEB_HOST`, `PUBLIC_API_HOST`,
`DEPLOY_SIGNING_KEY`, `VPS_*` settings, plus its `NEXT_PUBLIC_*` variables and
`FRONTEND_PORT` (must equal `FRONTEND_PORT` in the conf).

## New-installation checklist (in this order)

Each step can be re-run. Steps marked **Murat** are hard gates (root, AWS
spend, GitHub settings); the authorisation is recorded on AKK-549.

1. **DNS**: A/AAAA records for the web and API host names → the VPS.
2. **Headroom**: `free -m`, `df -h` (Relay, read-only); a second stack needs
   roughly up to 1 GB RAM and a few GB disk.
3. **Provision** (Murat / root grant): copy `deploy/host` from the release
   commit to the host and run, with this installation's values:

   ```bash
   git archive <sha> deploy/host deploy/caddy | ssh root@vps 'D=$(mktemp -d) && tar x -C "$D" && \
     WEB_HOST=app.pilot.example.com API_HOST=api.pilot.example.com \
     APP_PORT=3002 FRONTEND_PORT=3011 PG_PORT=15433 VALKEY_PORT=16380 \
     S3_BUCKET=<pilot bucket> CMP_SIGNING_PUBKEY="ssh-ed25519 AAAA… cmp-pilot" \
     bash "$D/deploy/host/provision.sh" pilot; rm -rf "$D"'
   ```

   It refuses (exit 2, nothing changed) if a port or host name is claimed by
   another installation's conf, served by another Caddy site directory, or
   (first run) a port is in use. It creates `cmp_pilot` (home 700, linger,
   rootless Docker, no SSH key), `cmp_deploy` and `cmp_ops` if missing, the
   conf, the signer line, `cmp-deploy-gate` and `cmp-health`, the Caddy and
   status directories, the sudoers file, the sshd drop-in, the nftables owner
   rules and `hidepid`. It ends with an audit of the `cmp_deploy` / `cmp_ops`
   keys (exit 3 if one lacks `restrict,command=`). It also installs
   `cmp-caddy-site` and the site template, and adds the nftables rule that
   keeps Caddy's admin API (port 2019) to root and caddy. Once per host, the
   main Caddyfile must contain `import sites/*/*.caddy`, no `log` directive
   (provision.sh warns), and no `admin` option other than `admin
   localhost:2019` (provision.sh refuses anything else, exit 2).
4. **Keys** (Murat): put the deploy public key into
   `/etc/ssh/cmp_authorized_keys/cmp_deploy` and the operator key(s) into
   `…/cmp_ops`, root:root 0644, each line prefixed as in *Access model*. Re-run
   `provision.sh <inst>` to see the audit pass.
5. **Bucket and IAM** (Murat, spend): `docs/runbooks/aws-installation-bucket.md`: own bucket (block
   public access, SSE-S3, versioning, lifecycle, CORS for this web host only),
   two IAM users whose policies name only this bucket.
6. **`backup-s3.env`** (root): write
   `/home/cmp_<inst>/apps/consultancy-infra/backup-s3.env` with the backup
   user's key and `BACKUP_S3_BUCKET` = the conf's `S3_BUCKET`;
   `chown cmp_<inst>:cmp_<inst>`, `chmod 600`.
7. **Database stack** (root, as the installation user):

   ```bash
   git archive <sha> deploy/infra | sudo runuser -u cmp_<inst> -- bash -c \
     'D=$(mktemp -d) && tar x -C "$D" && XDG_RUNTIME_DIR=/run/user/$(id -u) bash "$D/deploy/infra/install.sh"; rm -rf "$D"'
   ```

   It reads its ports from the conf, generates the passwords (first run),
   writes `app.env` (with `APP_PORT`), starts both containers, refuses to
   continue if a port listens beyond loopback, installs the backup timer and
   runs one backup (local dump + S3 copy).
8. **GitHub environment** (Murat): create it with himself as required reviewer
   and set the variables and secrets above (both repos).
9. **First signed deploys**: frontend first (*Deploy Frontend to VPS*,
   installation = the new one), then backend (*Deploy to VPS*). The backend
   deploy writes the Caddy site and reloads Caddy.
10. **Checks**: `curl -fsS https://<api host>/health`, open `https://<web host>/`,
    `ssh cmp_ops@<host>` shows the installation with `"health_http":200`, and
    `ss -ltn` shows the four ports on `127.0.0.1` only.
11. **Negative tests** (Probe/Aegis, synthetic data only): AKK-530 `fix-plan`
    §1 tests 1–10 and §4 tests 1–10. No real personal data before they pass
    and Aegis has verified them.

## What a backend deploy does

The workflow builds and tests the release, signs it with the environment's
`DEPLOY_SIGNING_KEY`, and makes one ssh call as `cmp_deploy`:
`release <inst> backend <sha> <web> <api>` with the signed envelope on stdin.
The gate verifies everything (see *Access model*), unpacks the release to
`~cmp_<inst>/apps/consultancy-backend/releases/<sha>`, writes the signed
`shared/.env`, and runs that release's `deploy/remote-release.sh` as
`cmp_<inst>` with `CMP_INSTALLATION=<inst>`:

1. Reads ports, host names and the Caddy directory from the conf; refuses
   host names that are not this installation's; validates the SHA; takes
   `~/apps/consultancy-backend/.lock`.
2. Refuses to start unless `shared/.env`, `app.env` (with this installation's
   `APP_PORT`), healthy `consultancy-postgres`/`consultancy-valkey` and the
   backup unit exist.
3. `npm ci --omit=dev` (skipped when the SHA is already live, so the running
   process keeps its `node_modules`), then installs the user units shipped in
   `deploy/systemd/` (only on change).
4. Runs `consultancy-backup.service` (a fresh dump and its S3 copy before any
   schema change). A failure stops the deploy with a pointer to the journal.
5. Runs `dist/jobs/migrate.js` from the **new** release through
   `systemd-run --user`, with the service's env files. Exit codes:
   0 up to date, 4 refused (the database has tables but no
   `drizzle.__drizzle_migrations`), 2 failed, 1 invalid `.env`. Any non-zero
   aborts the deploy before the code changes.
   Then runs `dist/jobs/seed-site-content.js` the same way (AKK-455): inserts
   the default website pages and blog categories from `scripts/seed-data`
   that are not in the database yet (`ON CONFLICT DO NOTHING`, never changes
   an edited row; legal pages are skipped because their fixtures are
   placeholders). A failure only prints a warning; nothing is written then.
6. Flips `current`, restarts the service, checks `http://127.0.0.1:$APP_PORT/health`.
7. Asks root for the Caddy site: `sudo -n /usr/local/sbin/cmp-caddy-site <inst>`
   renders `/etc/caddy/sites/<inst>/consultancy.caddy` from the conf and the
   root-owned template, validates the whole configuration, reloads Caddy and
   restores the previous file itself on failure (an unchanged site is a
   no-op). Then checks the public health URL.
8. Enables `consultancy-s3-deadletter-check.timer` and
   `cmp-health-snapshot.timer` (and writes the status file once), prunes to 5
   releases.

Steps 6 and 7 roll back on failure: previous release relinked and restarted
(the site file depends only on root-owned inputs, so a release rollback does
not change it). A
first deploy that fails at step 4 or later leaves `consultancy-backend.service`
stopped and disabled, so a reboot does not start an unchecked release.

### Shared Caddy (Aegis F6.2)

- **No access log**: neither the site template nor the main Caddyfile has a
  `log` directive; Caddy writes no access log without one.
- **Per-site TLS keys**: each host name gets its own ACME certificate and key
  (no wildcard, no shared certificate file) in Caddy's storage
  (`/var/lib/caddy/.local/share/caddy`, owner caddy, mode 0700).
- **Per-site upload limit**: `request_body { max_size <MAX_BODY> }` on both
  hosts (default 2MB; documents go straight to S3 with a presigned POST).
- No installation writes Caddy config: `cmp-caddy-site` (root) renders each
  site from root-owned inputs only; a duplicate host name fails `caddy
  validate`, the gate's allowlist and `provision.sh`'s collision check.
- Caddy's admin API stays on `localhost:2019`, reachable only by root and
  caddy (nftables). Check on the host: as `cmp_pilot`,
  `curl -s --max-time 3 localhost:2019/config/` must fail; as root it answers.

## Rollback

- **Code**: re-run the workflow for the same installation with the previous
  SHA as `ref`. By hand (Murat, as the installation user):
  `ln -sfn ~/apps/consultancy-backend/releases/<old sha> ~/apps/consultancy-backend/current && systemctl --user restart consultancy-backend.service`.
- **Database**: migrations are forward-only and never rolled back
  automatically. Restore the pre-deploy dump (below) only together with a code
  rollback to the release that matches it, and only after deciding that data
  written since the dump may be lost. **Restores are Murat-only.**

## Backups

`consultancy-backup` (installed to `~/apps/consultancy-infra/`) runs **as the
installation user**, with that installation's own `backup-s3.env` key and
bucket (Aegis F6.1): it refuses to run as root, and refuses to upload when
`BACKUP_S3_BUCKET` is not the `S3_BUCKET` of `/etc/cmp/installations/<inst>.conf`.
It runs daily at 03:30 (±15 min, `Persistent=true`) and before every backend
migration:
`pg_dump -Fc` over the container's local socket, verified with
`pg_restore --list`, kept 14 days, then copied to S3 and read back (size,
SSE, SHA-256). A failure of either part fires
`consultancy-backup-failed.service`, which appends a line to
`~/.local/state/consultancy/backup-failures.log`. The local dump is kept even
when the upload fails.

Agents see the result only through the status line (`last_backup`); the
commands below are for Murat, as the installation user.

```bash
systemctl --user list-timers consultancy-backup.timer
systemctl --user is-failed consultancy-backup.service      # "failed" = act
tail -n 5 ~/.local/state/consultancy/backup-failures.log
ls -lt ~/backups/consultancy | head
```

### Restore test (weekly) and real restore

An automatic weekly restore test into a throwaway container, and alerts on
stale or failed backups, run from `deploy/monitor/` (see `vps-monitoring.md`,
AKK-1117). The commands below are the manual version.

Restored data is content data: no human or agent views restored content. The automated `vps-restore-test` is the only allowed restore of the prod dump besides Murat's real restore (as the installation user).

```bash
DUMP=~/backups/consultancy/<file>.dump
docker exec consultancy-postgres createdb -U consultancy restore_check
docker exec -i consultancy-postgres pg_restore -U consultancy -d restore_check --no-owner < "$DUMP"
docker exec consultancy-postgres psql -U consultancy -d restore_check -Atc 'select count(*) from drizzle.__drizzle_migrations'
docker exec consultancy-postgres dropdb -U consultancy restore_check
```

A real restore always goes through *Real restore* below: the erasure ledger
must be in place before the backend starts again.

### Off-host copy (S3)

Authorization: AKK-222 `authorization` (row 4). Setup and policy: AKK-231
`s3-backup-setup`.

- Target: `s3://<this installation's bucket>/backups/postgres/<dump name>`
  (eu-central-1); production: `akkus-studio-consultancy-documents-prod`. Each
  installation has its own bucket and backup IAM user (`deploy/aws/`), so no
  installation's key can read or write another's backups. The documents live under `private/`; the app's IAM user has
  no access to `backups/`, and the backup user has none to `private/`.
- Upload: plain `curl --aws-sigv4` (no AWS CLI on the host), one PUT with
  `x-amz-content-sha256` and `x-amz-checksum-sha256`, then a HEAD read-back.
- IAM user `app/consultancy-db-backup`, policy `app/consultancy-db-backup-put`:
  `s3:PutObject` only with `If-None-Match: *` and SSE `AES256`, plus
  `s3:GetObject`, both on `backups/postgres/*`. It cannot list, overwrite or
  delete, so a stolen key cannot destroy existing backups.
- Encryption: SSE-S3 (AES256), enforced by the policy and the bucket default;
  TLS only (bucket policy). **No client-side encryption**: the decryption key
  would need a safe home off this host, which does not exist yet. Revisit if
  one does.
- Retention: lifecycle rule `db-backups-expire-14d` (current versions expire
  after 14 days, the noncurrent version 1 day later) and
  `db-backups-remove-expired-delete-markers`. The documents rule is separate.
- Credentials: `~/apps/consultancy-infra/backup-s3.env` of the installation
  user, mode 600, written by root, never in git or GitHub. Format (values on
  the host only):

  ```
  AWS_ACCESS_KEY_ID=...
  AWS_SECRET_ACCESS_KEY=...
  BACKUP_S3_BUCKET=<this installation's bucket, = S3_BUCKET in its conf>
  BACKUP_S3_REGION=eu-central-1
  BACKUP_S3_PREFIX=backups/postgres/
  ```

  Rotating the key: create a second key for the user, replace the two key
  lines, run `systemctl --user start consultancy-backup.service`, then delete
  the old key.

Restore from S3 (the host is gone, or the local dump is): download the object
with an admin role (`aws s3 cp s3://.../backups/postgres/<file> .`) and the
newest `ledger/` object, then follow *Real restore*.

Erasure ledger copies (AKK-542) go to `ledger/<dump name>.jsonl` in the same
bucket. The backup IAM user also needs `s3:PutObject` (new objects, SSE-S3)
and `s3:GetObject` on `ledger/*`, and the bucket a 30-day `ledger/` rule:
templates in `deploy/aws/`.

## Retention and automatic purge (AKK-813)

Closed cases are purged automatically. A consultant (or admin) closes a case
(`POST /students/:id/close-case`); the clock then runs per installation:

| What | When (default) | Setting |
|---|---|---|
| Documents: rows deleted, S3 keys (with the row's bucket) go to `s3_deletion_queues` | 90 days after close | `documents_after_case_closed_days` (30-730) |
| Account data: account, profile (free text, passport number), messages and conversations, applications incl. notes, appointments, assignments, enrolments, document requests, payment notes | 180 days after close | `account_data_after_case_closed_days` (30-3650) |
| Kept: payments (note removed) and invoices, linked only to the anonymised user id | statutory period (tax adviser) | not purged |
| Inactivity rule: consultant gets a notice after N months without activity, auto-close after 30 days without an answer | 24 months | `inactivity_months` (6-120) |

- **Never purged:** a student without `case_closed_at`; a student under a
  legal hold (`PUT /students/:id/retention-hold`, hold wins). Reopening
  (`reopen-case`) cancels the purge until the documents were purged (then 409).
- **Job:** daily in the API process (`RETENTION_JOB_ENABLED`), batch-limited
  (200 per kind and run), idempotent. A student is re-checked under a row lock,
  so a reopen or a new hold cancels a purge that is about to run.
- **First run is a dry-run:** the first 7 days on an installation only report
  (counts, no ids, in `GET /admin/retention/status`). Nothing is purged until
  then. `GET /admin/retention/upcoming` lists who is purged in the next 14 days.
- **Manual / dry-run:** `node dist/jobs/retention-purge.js --dry-run` counts
  and changes nothing (not even the report). Without the flag it runs for real.
  Logs hold counts only.
- **Switching a period off** (`PUT /admin/retention/settings`, value `null`)
  needs `confirmDisable=true` and is written to `retention_events` and the log.
  Audit rows (`retention_events`, `passport_number_reveals`) are kept 12 months.
- **Storage `revoked`:** the purge still finishes; S3 deletions wait in the
  queue (`blocked_reason`, not a dead letter) until storage is back.
- **Ledger and restore:** every purge writes a ledger line first (`anonymize`
  for account data, `purge_documents` for documents only), so the replay at the
  next start re-applies it after a restore (see *Erasure ledger*).
- **Rollback caveat:** an older backend build does not know the
  `purge_documents` ledger action and treats such a line as corrupt, so its
  replay refuses to start (exit 3). After the first retention purge, roll back
  only to a build that includes AKK-813, or first remove the `purge_documents`
  lines from the ledger (the purged documents then stay in the deletion queue
  and the next backup restore must replay them by hand).
- **Residual copies:** DB backups 14 days, ledger 30 days, noncurrent S3
  versions up to 27 days. A purged person can survive in backups for ~30 days.
- **Inactivity limit:** activity is read from sessions, sent messages, uploads,
  appointments, payments and "keep open". A student who always signs out leaves
  no session row; the consultant notice and the 14-day advance notice are the
  safety net.

## Erasure ledger (AKK-542)

Account erasures (`anonymizeUser`: admin/consultant delete of a student or
consultant, `DELETE /api/v1/me/permanent`) are recorded outside the database,
so restoring an older backup cannot silently bring an erased person back.
Design: AKK-530 `fix-plan` §2 (F7). Account closure (`softDeleteUser`) is not
recorded.

- **File:** `ERASURE_LEDGER_PATH`, default `%h/state/erasure-ledger.jsonl`
  from the backend unit (a value in `shared/.env` wins). Mode 600, directory
  700, both created by the replay job or the server at start. One line per
  erasure, exactly
  `{"v":1,"ts":"<UTC ISO>","userId":"<uuid>","role":"student|consultant|admin","action":"anonymize|purge_documents"}`
  (`purge_documents` = retention purge of the documents only, AKK-813):
  no name, no e-mail, no free text.
- **Write:** inside the erasure transaction, before commit, with fsync. If the
  line cannot be written (missing directory, read-only file, full disk), the
  erasure rolls back and the API answers 500. Fix the file system, then the
  admin retries.
- **Required in production:** without `ERASURE_LEDGER_PATH` the API server
  and the replay job refuse to start (`NODE_ENV=production`).
- **Retention:** entries older than 30 days are pruned daily by the server and
  at every start by the replay job (dumps are kept 14 days). The S3 copies
  expire after 30 days (`deploy/aws/bucket-lifecycle.template.json`).
- **Off-host copy:** `consultancy-backup` uploads a snapshot right after each
  dump to `ledger/<dump name without .dump>.jsonl` in the bucket named in this
  installation's `backup-s3.env`, and to no other bucket. No erasure yet
  means an empty object. A failed ledger upload fails the run
  (`OnFailure=` fires) after the dump upload.
- **Replay:** `ExecStartPre` of `consultancy-backend.service` runs
  `node dist/jobs/erasure-replay.js --apply` before every start. It re-runs
  the erasure for every listed user that is in the database and not erased
  yet, which also re-queues their restored document keys in
  `s3_deletion_queues`; users that are missing or already erased are skipped.
  It writes no new ledger line and logs counts only:

  ```bash
  journalctl --user -u consultancy-backend.service | grep '"erasure replay done"' | tail -n 1
  # {"apply":true,"entries":3,"users":3,"applied":0,"pending":0,"alreadyErased":3,"notFound":0,"s3KeysQueued":0,...}
  ```

  Dry run (counts only, changes nothing), with the service's environment:

  ```bash
  systemd-run --user --wait --pipe --quiet --collect \
    -p EnvironmentFile=$HOME/apps/consultancy-backend/shared/.env \
    -p EnvironmentFile=$HOME/apps/consultancy-infra/app.env \
    -p Environment=ERASURE_LEDGER_PATH=$HOME/state/erasure-ledger.jsonl \
    -p Environment="PATH=$PATH" \
    -- node $HOME/apps/consultancy-backend/current/dist/jobs/erasure-replay.js --dry-run
  ```

  Exit codes: 0 done; 2 failed (database unreachable after 60 s, file system
  error); 3 a ledger line is invalid; 4 `ERASURE_LEDGER_PATH` unset in
  production. Any non-zero code keeps the backend stopped (fail closed). A
  rollback to a release from before AKK-542 skips the replay with a message.
- **Exit 3 (corrupt line):** the journal names the line number only. Do not
  delete the ledger and do not start the backend without it. Look at that line
  (`sed -n '<n>p' ~/state/erasure-ledger.jsonl`, never paste it anywhere): a
  line cut off by a crash mid-write is the last line and can be removed
  (`sed -i '$d'`) after copying the file aside; anything else, take the newest
  `ledger/` object from S3 and compare. Record what was done in the
  decision-log, without IDs.

### Rollout (once per installation, after the AWS change)

1. Murat: add `ledger/*` to the backup IAM user's policy and the 30-day
   `ledger/` lifecycle rule to that installation's bucket
   (`deploy/aws/`, merge with the existing lifecycle rules).
2. Deploy the release (the unit gets `ERASURE_LEDGER_PATH` and the replay).
3. Re-run `deploy/infra/install.sh` so the new `consultancy-backup` is
   installed, then `systemctl --user start consultancy-backup.service` and
   check that both `backups/postgres/<dump>` and `ledger/<dump>.jsonl` were
   read back in its journal.

Step 3 after step 1: the new backup script fails without the `ledger/*`
permission. The old script keeps running until step 3.

### Real restore

**Murat-only** (AKK-543, F5): run every step as root through
`runuser -u cmp_<inst>` (see *Working as an installation user*). No agent key
can reach these files; a break-glass grant to Relay must be recorded with an
end time.

1. `systemctl --user stop consultancy-backend.service`.
2. Take one more dump: `systemctl --user start consultancy-backup.service`.
3. Copy the ledger aside: `cp -p ~/state/erasure-ledger.jsonl ~/state/erasure-ledger.before-restore.jsonl`.
   **Host lost** (no local ledger): download the newest `ledger/` object of
   *this* installation's bucket (newer than or equal to the dump you
   restore) to `~/state/erasure-ledger.jsonl`, `chmod 600` it.
4. `docker exec -i consultancy-postgres pg_restore -U consultancy --clean --if-exists -d consultancy < <dump>`.
5. `systemctl --user start consultancy-backend.service`. The replay runs
   first; if it exits non-zero the backend stays down (see exit codes).
6. Check the counts in the journal (`"erasure replay done"`): `applied` is the
   number of erasures redone. Record the restore point, the dump name and
   the counts (no IDs) in the decision-log.
7. **Host lost only:** erasures made after the newest S3 ledger copy (up to
   24 h, the backup interval) are not in it. Tell the customer admin the
   restore point in writing and ask them to confirm every erasure since then;
   redo the ones they name in the admin UI. Record their answer.

## Passport-number encryption (AKK-809)

Passport numbers are encrypted in the database (AES-256-GCM, column
`student_profiles.passport_number_enc`); the API returns only the last four
digits (`passportNumberLast4`, `passportNumberSet`). The full number is
available through `GET /students/:id/passport-number` for the student and
the assigned consultant only; every call writes an audit log line (who,
when, never the number). Admins see the masked value only.

**Key.** `PASSPORT_ENC_KEY` (32 random bytes, base64: `openssl rand -base64 32`)
and `PASSPORT_ENC_KEY_ID` (default `k1`) go into the installation's
`VPS_ENV_FILE` secret. Production **refuses to start without the key**, so
set it before the release that contains this change. Generate one key per
installation, never commit it, never reuse it across installations. Residual
risk to state in the AVV: the key sits on the same host as the database, so
root on the host can decrypt; the gain is that dumps, off-host copies and
DB-only access no longer hold plaintext. **Losing the key loses the numbers**:
keep a copy in the owner's password manager, not in the backups next to the
dumps.

**Rotation.** Set a new `PASSPORT_ENC_KEY` with a new `PASSPORT_ENC_KEY_ID`
(`k2`) and move the old one to `PASSPORT_ENC_PREVIOUS_KEYS="k1:<base64>"`.
New writes use `k2`, old rows stay readable. Re-encrypting old rows is not
part of v1.

**Rollout (once per installation).**
1. Add the key to `VPS_ENV_FILE`, deploy. The migration only adds columns;
   the plaintext column stays, and the API already returns masked values.
2. Run the backfill as the installation user (idempotent, counts only):
   `node dist/jobs/passport-backfill.js --dry-run`, then without the flag.
3. Verify: `node dist/jobs/passport-backfill.js --verify` must exit 0
   (`pending`, `mismatched`, `undecryptable` all 0).
4. Take a fresh backup, then `node dist/jobs/passport-backfill.js
   --clear-plaintext` (irreversible: sets `passport_number` to NULL, but only
   after it re-runs the verification and finds it clean).
5. Only then deploy the second migration (drops `passport_number`). Old
   plaintext can remain in dumps for up to 14 days after the drop (AVV).

**Rollback caveat.** Every save on the new release writes
`passport_number = NULL` and keeps the value only in `passport_number_enc`.
Rolling back to a release from before AKK-809, even before step 4, therefore
shows **no** passport number for every student whose number was saved or
changed on the new release. Nothing is lost: the value is still encrypted in
the database and comes back when the new release is deployed again. Do not
let anyone edit passport numbers on the old release: its plaintext and the
encrypted value would then disagree. Treat a rollback as "passport numbers
temporarily hidden", not as "loses nothing".

**Key handling.** The key file/env entry is mode 0600, owned by the
installation user, and is excluded from database dumps, the off-host copy,
the repository and logs. Keep an offline copy in the owner's password
manager. **Restore test (part of acceptance):** after restoring a dump on a
test host with the key in place, `node dist/jobs/passport-backfill.js
--verify` must exit 0; without the key it must report `undecryptable`.

**Reveal audit.** Every reveal writes a row to `passport_number_reveals`
(actor, role, subject, request id, time; never the number). Keep 12 months,
then delete; the ids are pseudonymous after an erasure. Reveals are limited
to `PASSPORT_REVEAL_LIMIT_PER_HOUR` (default 10) per user. Relay to confirm
(unknown today): Postgres `log_statement` is not `all`, and the log rotation
period.

## Migration refused (exit 4)

The target database has tables but no drizzle journal: it was created by
`db:push`, by hand, or `DATABASE_URL` points at the wrong database. Nothing was
changed. Check `app.env` points at `consultancy` on this installation's
`PG_PORT` (from its conf). Do not create
the journal table by hand to get past the check.

## Infra operations

Murat, as the installation user. `compose.yaml` takes its ports from the
environment, so export them from the conf first:

```bash
cd ~/apps/consultancy-infra
inst="$(id -un)"; inst="${inst#cmp_}"
export PG_PORT="$(sed -n 's/^PG_PORT=//p' /etc/cmp/installations/$inst.conf)"
export VALKEY_PORT="$(sed -n 's/^VALKEY_PORT=//p' /etc/cmp/installations/$inst.conf)"
docker compose --env-file .env ps
docker compose --env-file .env logs --tail 50 postgres
docker compose --env-file .env pull && docker compose --env-file .env up -d --wait   # minor image updates
```

`POSTGRES_PASSWORD` only applies when the volume is first created. To rotate
it: `ALTER ROLE consultancy PASSWORD ...` inside the container, update `.env`,
re-run `install.sh` (rewrites `app.env`), restart the backend.

### Container logs (retention, AKK-847)

Postgres logs to stderr (`logging_collector=off`, `log_statement=none`,
`log_parameter_max_length_on_error=0`: no SQL text or parameters in the log).
Docker keeps the stderr of both containers with the `json-file` driver,
set per service in `compose.yaml`: **at most 3 files of 10 MB per container**
(30 MB, oldest file dropped first). Recreating a container deletes its log.
There is no other copy: the log is not shipped anywhere. For the AVV this is
the log retention: "bounded by size, at most 30 MB per container, kept only
on the server". The age depends on log volume (production Postgres: 32 KB
after 10 days, measured 2026-12-19, so in practice the log covers the whole
lifetime of the container).
`deploy/infra/test/compose-logging.test.sh` (CI) fails if a service loses
the block.

The setting applies only when a container is **created**. A new installation
(`install.sh`, `install-demo.sh`) gets it from the start. An existing stack
keeps unbounded logs until its containers are recreated (`docker compose ...
up -d --wait` after the new `compose.yaml` is in place), which restarts
Postgres: a short database outage. For production that is a recorded owner
decision plus a fresh backup first. Check after recreation:

```bash
docker inspect -f '{{.Name}} {{.HostConfig.LogConfig.Type}} {{.HostConfig.LogConfig.Config}}' \
  consultancy-postgres consultancy-valkey
# want: json-file map[max-file:3 max-size:10m]
```

## Demo: switches for one external prospect (AKK-1044, AKK-1049)

All of these are optional and change nothing while unset, so production is
untouched. Set them in the `demo` installation's environment only.

| Variable | Effect |
| --- | --- |
| `MAIL_RECIPIENT_ALLOWLIST` | Comma list of addresses or domains (`@mail.akkusstudio.com`). `sendMail` drops every other recipient and logs one warn line with the dropped count and domains, never an address. |
| `AUTH_SIGNUP_ENABLED=false` | `/api/auth/sign-up*` answers 403. Admins can still create consultants (server-side). |
| `DEMO_LOGIN_ENABLED`, `DEMO_LOGIN_CREDENTIAL_TO`, `DEMO_LOGIN_STATE_FILE` | Switch the prospect-login job on, name the only mailbox that receives passwords, and the JSON state file (absolute path, e.g. `%h/state/demo-login.json`; no DB change). |

The release now contains `dist/jobs/seed-demo.js`, `seed-demo-remove.js` and
`seed-demo-check.js` (same behaviour and guard as `npm run seed:demo*`; they
read `DEMO_SEED_PASSWORD` and need `DEMO_SEED_ALLOW_PRODUCTION=true` under
`NODE_ENV=production`). `deploy/remote-release.sh` does not run them.

Prospect logins, as the demo installation user, in the release directory:

```bash
node dist/jobs/demo-login.js create --label p01 [--days 14] [--role admin]
node dist/jobs/demo-login.js list
node dist/jobs/demo-login.js revoke --label p01
node dist/jobs/demo-login.js expire     # revokes every p* login past its expiry; run daily
```

`create` refuses unless `APP_WEB_HOST` is `demo.akkusstudio.com` and
`DEMO_LOGIN_ENABLED=true`, refuses while another `p*` login is active, mails
the generated password to `DEMO_LOGIN_CREDENTIAL_TO` (which must pass the
allowlist) and prints label, user and expiry only. `revoke` sets the user
`inactive` and deletes its sessions.

Notes:

- An **empty** `MAIL_RECIPIENT_ALLOWLIST` counts as unset and sends to
  everyone. Before the first prospect login, check on the demo installation
  that the variable is set.
- If `create` fails after the user was made (state file not writable), an
  untracked login may exist; run `revoke --label pNN` for it. Do not run two
  `create` commands at the same time.
- The seed jobs now ship in every release. Their guard checks `NODE_ENV`
  only; never run them on production.
