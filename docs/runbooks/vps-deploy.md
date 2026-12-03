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
| Backend | `~/apps/consultancy-backend/{releases/<sha>,current,shared/.env}`, unit `consultancy-backend.service` | 3001 |
| Frontend | `~/apps/consultancy-frontend/{releases/<sha>,current,shared/.env}`, unit `consultancy-frontend.service` | 3010 |
| Postgres 18 | container `consultancy-postgres`, volume `consultancy-infra_pgdata` | 15432 |
| Valkey 8 | container `consultancy-valkey`, volume `consultancy-infra_valkeydata` | 16379 |
| Infra config | `~/apps/consultancy-infra/{compose.yaml,.env,app.env,consultancy-backup}` | |
| Backups | `~/backups/consultancy/consultancy-<UTC stamp>.dump` (14 days) | |
| Alert marker files | `~/.local/state/consultancy/{backup-failures,s3-deadletter-alerts}.log` | |
| Caddy site | `/etc/caddy/sites/otto/consultancy.caddy` (rendered from `deploy/caddy/consultancy.caddy`) | 80/443 |

User units live in `~/.config/systemd/user/`. Use `systemctl --user ...` and
`journalctl --user -u <unit>`.

### Environment files

| File | Source | Holds |
|---|---|---|
| `~/apps/consultancy-backend/shared/.env` | GitHub secret `VPS_ENV_FILE`, rewritten on every deploy | app settings, auth secret, AWS, SMTP |
| `~/apps/consultancy-infra/.env` | generated once by `deploy/infra/install.sh` | `POSTGRES_PASSWORD`, `VALKEY_PASSWORD` |
| `~/apps/consultancy-infra/app.env` | written by `deploy/infra/install.sh` from the file above | `DATABASE_URL`, `AWS_REDIS_URL` |

The backend units load `shared/.env` first and `app.env` second, so the two
database keys always come from the server. They do not need to be in
`VPS_ENV_FILE`; if they are, they are ignored. The database passwords never
leave the host. All three files are mode 600. Never print them.

## GitHub settings (backend repo)

| Name | Kind | Value |
|---|---|---|
| `VPS_HOST` | secret | the VPS address |
| `VPS_PORT` | variable | `2003` |
| `VPS_USER` | variable | `otto_agent` |
| `VPS_SSH_KEY` | secret | a deploy key authorized for `otto_agent` |
| `VPS_KNOWN_HOSTS` | variable (optional, recommended) | the server's `[host]:2003 ssh-ed25519 ...` line; without it the workflow trusts `ssh-keyscan` |
| `PUBLIC_WEB_HOST` / `PUBLIC_API_HOST` | variables | the app. and api. host names |
| `VPS_ENV_FILE` | secret | the app `.env`; `APP_PORT=3001`, no `DATABASE_URL`/`AWS_REDIS_URL` needed |
| `VPS_APP_ROOT` | variable | **no longer used**, may be deleted; the path is fixed to `apps/consultancy-backend` |

## First-time provisioning (in this order)

Needs a recorded authorization for new production infrastructure (AKK-184
supplement). Each step can be re-run.

1. **Postgres + Valkey + backup timer.** Copy `deploy/infra` from the release
   commit to the host and run the installer as `otto_agent`:

   ```bash
   git archive <sha> deploy/infra | ssh vps 'D=$(mktemp -d) && tar x -C "$D" && bash "$D/deploy/infra/install.sh"; rm -rf "$D"'
   ```

   It generates the passwords (first run only), writes `app.env`, starts both
   containers with `docker compose up --wait`, refuses to continue if either
   port listens beyond loopback, installs and enables
   `consultancy-backup.timer` and runs one backup.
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
3. `npm ci --omit=dev`, then installs the user units shipped in
   `deploy/systemd/` (only on change).
4. Runs `consultancy-backup.service` (a fresh dump before any schema change).
5. Runs `dist/jobs/migrate.js` from the **new** release through
   `systemd-run --user`, with the service's env files. Exit codes:
   0 up to date, 4 refused (the database has tables but no
   `drizzle.__drizzle_migrations`), 2 failed, 1 invalid `.env`. Any non-zero
   aborts the deploy before the code changes.
6. Flips `current`, restarts the service, checks `http://127.0.0.1:3001/health`.
7. Renders and installs the Caddy site (backup/restore of the previous file,
   full `caddy validate` before every reload), checks the public health URL.
8. Enables `consultancy-s3-deadletter-check.timer`, prunes to 5 releases.

Steps 6 and 7 roll back on failure: previous Caddy file restored (or the new
file removed on a first deploy), previous release relinked and restarted.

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
`pg_restore --list`, kept 14 days. A failure fires
`consultancy-backup-failed.service`, which appends a line to
`~/.local/state/consultancy/backup-failures.log`.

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

**Gap:** the dumps are on the same disk as the database. An encrypted
off-host copy (the former age + rclone/B2 job) is a follow-up that needs its
own authorization.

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
