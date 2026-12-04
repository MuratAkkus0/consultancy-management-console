# VPS deploy (rootless, otto_agent)

How the consultancy backend, frontend, database and cache run on the company
VPS, and how to provision, deploy, roll back and restore them. Decisions:
AKK-221 / AKK-193 `decision-log`.

## Layout

Everything runs as the unprivileged user `otto_agent` (linger on, so user
services start at boot). The only root command anywhere in this flow is
`sudo -n systemctl reload caddy`.

| What | Where | Port (127.0.0.1 only) |
|---|---|---|
| Backend | `~/apps/consultancy-backend/{releases/<sha>,current,shared/.env}`, unit `consultancy-backend.service` | `APP_PORT` from `shared/.env` (default 3001) |
| Frontend | `~/apps/consultancy-frontend/{releases/<sha>,current,shared/.env}`, unit `consultancy-frontend.service` | 3010 |
| Postgres 18 | container `consultancy-postgres`, volume `consultancy-infra_pgdata` | 15432 |
| Valkey 8 | container `consultancy-valkey`, volume `consultancy-infra_valkeydata` | 16379 |
| Infra config | `~/apps/consultancy-infra/{compose.yaml,.env,app.env,backup-s3.env,consultancy-backup}` | |
| Backups | `~/backups/consultancy/consultancy-<UTC stamp>.dump` (14 days), copied to `s3://akkus-studio-consultancy-documents-prod/backups/postgres/` (14 days) | |
| Alert marker files | `~/.local/state/consultancy/{backup-failures,s3-deadletter-alerts}.log` | |
| Caddy site | `/etc/caddy/sites/otto/consultancy.caddy` (rendered from `deploy/caddy/consultancy.caddy`) | 80/443 |

User units live in `~/.config/systemd/user/`. Use `systemctl --user ...` and
`journalctl --user -u <unit>`.

### Environment files

| File | Source | Holds |
|---|---|---|
| `~/apps/consultancy-backend/shared/.env` | GitHub secret `VPS_ENV_FILE` plus the SMTP block (see below), rewritten on every deploy | app settings, auth secret, AWS, SMTP |
| `~/apps/consultancy-infra/.env` | generated once by `deploy/infra/install.sh` | `POSTGRES_PASSWORD`, `VALKEY_PASSWORD` |
| `~/apps/consultancy-infra/app.env` | written by `deploy/infra/install.sh` from the file above | `DATABASE_URL`, `AWS_REDIS_URL` |
| `~/apps/consultancy-infra/backup-s3.env` | placed by hand once (see *Off-host copy*); `install.sh` refuses to run without it | backup IAM user key, `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_PREFIX` |

The backend units load `shared/.env` first and `app.env` second, so the two
database keys always come from the server. They do not need to be in
`VPS_ENV_FILE`; if they are, they are ignored. The database passwords never
leave the host. All four files are mode 600. Never print them.

## GitHub settings (backend repo)

| Name | Kind | Value |
|---|---|---|
| `VPS_HOST` | secret | the VPS address |
| `VPS_PORT` | variable | `2003` |
| `VPS_USER` | variable | `otto_agent` |
| `VPS_SSH_KEY` | secret | a deploy key authorized for `otto_agent` |
| `VPS_KNOWN_HOSTS` | variable (optional, recommended) | the server's `[host]:2003 ssh-ed25519 ...` line; without it the workflow trusts `ssh-keyscan` |
| `PUBLIC_WEB_HOST` / `PUBLIC_API_HOST` | variables | the app. and api. host names |
| `VPS_ENV_FILE` | secret | the app `.env`; `APP_PORT` (default 3001; the deploy reads it for the health check and the Caddy upstream), no `DATABASE_URL`/`AWS_REDIS_URL` needed |
| `SMTP_USER` / `SMTP_PASS` | secrets (optional) | Brevo SMTP login and SMTP key. When both are set, the deploy appends `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_FROM=no-reply@akkusstudio.com` and the two secrets to `shared/.env`, replacing any `SMTP_*` lines from `VPS_ENV_FILE`. With either one missing, email stays disabled and the app still boots. Values may only contain `A-Z a-z 0-9 @ . _ + = / : -`. |
| `VPS_APP_ROOT` | variable | **no longer used**, may be deleted; the path is fixed to `apps/consultancy-backend` |

## First-time provisioning (in this order)

Needs a recorded authorization for new production infrastructure (AKK-184
supplement). Each step can be re-run.

1. **Postgres + Valkey + backup timer.** Copy `deploy/infra` from the release
   commit to the host and run the installer as `otto_agent`:

   ```bash
   git archive <sha> deploy/infra | ssh vps 'D=$(mktemp -d) && tar x -C "$D" && bash "$D/deploy/infra/install.sh"; rm -rf "$D"'
   ```

   It needs `backup-s3.env` in place first (see *Off-host copy*). It
   generates the passwords (first run only), writes `app.env`, starts both
   containers with `docker compose up --wait`, refuses to continue if either
   port listens beyond loopback, installs and enables
   `consultancy-backup.timer` and runs one backup (local dump + S3 copy).
2. **Frontend**: run the frontend repo's *Deploy Frontend to VPS* workflow.
   No Caddy change yet, so nothing is public.
3. **Backend**: run *Deploy to VPS*. `remote-release.sh` takes a backup,
   migrates (0000 to latest on the empty database), starts the backend,
   writes the Caddy site and reloads Caddy, checks
   `https://<api host>/health`, then enables the hourly dead-letter timer.
4. **Checks**: `curl -fsS https://<api host>/health`, open
   `https://<web host>/`, `systemctl --user list-timers`, and
   `ss -ltn | grep -E ':(3001|3010|15432|16379) '` shows `127.0.0.1` only.

## What a backend deploy does

`deploy/remote-release.sh`, streamed over ssh by the workflow:

1. Validates host names and the SHA; takes `~/apps/consultancy-backend/.lock`.
2. Refuses to start unless `shared/.env`, `app.env`, healthy
   `consultancy-postgres`/`consultancy-valkey` and the backup unit exist.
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
7. Renders and installs the Caddy site (backup/restore of the previous file,
   full `caddy validate` before every reload), checks the public health URL.
8. Enables `consultancy-s3-deadletter-check.timer`, prunes to 5 releases.

Steps 6 and 7 roll back on failure: previous Caddy file restored (or the new
file removed on a first deploy), previous release relinked and restarted. A
first deploy that fails at step 4 or later leaves `consultancy-backend.service`
stopped and disabled, so a reboot does not start an unchecked release.

## Rollback

- **Code**: re-run the workflow with the previous SHA as `ref`, or by hand:
  `ln -sfn ~/apps/consultancy-backend/releases/<old sha> ~/apps/consultancy-backend/current && systemctl --user restart consultancy-backend.service`.
- **Database**: migrations are forward-only and never rolled back
  automatically. Restore the pre-deploy dump (below) only together with a code
  rollback to the release that matches it, and only after deciding that data
  written since the dump may be lost.

## Backups

`consultancy-backup` (installed to `~/apps/consultancy-infra/`) runs daily at
03:30 (±15 min, `Persistent=true`) and before every backend migration:
`pg_dump -Fc` over the container's local socket, verified with
`pg_restore --list`, kept 14 days, then copied to S3 and read back (size,
SSE, SHA-256). A failure of either part fires
`consultancy-backup-failed.service`, which appends a line to
`~/.local/state/consultancy/backup-failures.log`. The local dump is kept even
when the upload fails.

```bash
systemctl --user list-timers consultancy-backup.timer
systemctl --user is-failed consultancy-backup.service      # "failed" = act
tail -n 5 ~/.local/state/consultancy/backup-failures.log
ls -lt ~/backups/consultancy | head
```

### Restore test (weekly) and real restore

```bash
DUMP=~/backups/consultancy/<file>.dump
docker exec consultancy-postgres createdb -U consultancy restore_check
docker exec -i consultancy-postgres pg_restore -U consultancy -d restore_check --no-owner < "$DUMP"
docker exec consultancy-postgres psql -U consultancy -d restore_check -Atc 'select count(*) from drizzle.__drizzle_migrations'
docker exec consultancy-postgres dropdb -U consultancy restore_check
```

A real restore: stop `consultancy-backend.service`, take one more dump, then
`pg_restore --clean --if-exists -d consultancy` the chosen dump and start the
service.

### Off-host copy (S3)

Authorization: AKK-222 `authorization` (row 4). Setup and policy: AKK-231
`s3-backup-setup`.

- Target: `s3://akkus-studio-consultancy-documents-prod/backups/postgres/<dump name>`
  (eu-central-1). The documents live under `private/`; the app's IAM user has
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
- Credentials: `~/apps/consultancy-infra/backup-s3.env`, mode 600, never in git
  or GitHub. Format (values on the host only):

  ```
  AWS_ACCESS_KEY_ID=...
  AWS_SECRET_ACCESS_KEY=...
  BACKUP_S3_BUCKET=akkus-studio-consultancy-documents-prod
  BACKUP_S3_REGION=eu-central-1
  BACKUP_S3_PREFIX=backups/postgres/
  ```

  Rotating the key: create a second key for the user, replace the two key
  lines, run `systemctl --user start consultancy-backup.service`, then delete
  the old key.

Restore from S3 (the host is gone, or the local dump is): download the object
with an admin role (`aws s3 cp s3://.../backups/postgres/<file> .`), then
restore it as below.

## Migration refused (exit 4)

The target database has tables but no drizzle journal: it was created by
`db:push`, by hand, or `DATABASE_URL` points at the wrong database. Nothing was
changed. Check `app.env` points at `consultancy` on port 15432. Do not create
the journal table by hand to get past the check.

## Infra operations

```bash
cd ~/apps/consultancy-infra
docker compose --env-file .env ps
docker compose --env-file .env logs --tail 50 postgres
docker compose --env-file .env pull && docker compose --env-file .env up -d --wait   # minor image updates
```

`POSTGRES_PASSWORD` only applies when the volume is first created. To rotate
it: `ALTER ROLE consultancy PASSWORD ...` inside the container, update `.env`,
re-run `install.sh` (rewrites `app.env`), restart the backend.
