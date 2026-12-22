# VPS monitoring (AKK-1117)

Approved scope: AKK-1116 (Vector). No new service, no cost. The checks run on
the VPS as `otto_agent`. When something is wrong, they append a line to an
alert file. Relay's hourly Paperclip routine reads that file over ssh and turns
new lines into tasks. The host holds **no Paperclip credentials** and never
pushes anything.

Files: `deploy/monitor/` in this repository.

| File | Installed to | What |
|---|---|---|
| `vps-monitor` | `~/.local/bin/vps-monitor` | checks + alert file (`check`, `pending`, `ack`, `emit`, `clear`, `restore-ok`) |
| `vps-restore-test` | `~/.local/bin/vps-restore-test` | weekly restore of the newest dump into a throwaway container |
| `installations.conf` | `~/.config/vps-monitor/installations.conf` | URLs, backup dir/unit, Postgres container per installation |
| `vps-monitor.{service,timer}` | `~/.config/systemd/user/` | every 5 minutes |
| `vps-restore-test.{service,timer}` | `~/.config/systemd/user/` | Sunday 05:15 (±10 min, `Persistent=true`) |
| `test/vps-monitor.test.sh` | (CI only) | fakes for curl/df/systemctl/docker |
| `valkey-acl-watch` | `~/.local/bin/valkey-acl-watch` | Valkey ACL LOG → alert file (AKK-1227, see below) |
| `valkey-acl-watch.{service,timer}` | `~/.config/systemd/user/` | every 15 minutes |
| `user-dropins/service.d/50-akk1227-umask.conf` | `~/.config/systemd/user/service.d/` | `UMask=0077` for every user service |
| `user-dropins/docker.service.d/50-akk1227-umask.conf` | `~/.config/systemd/user/docker.service.d/` | `UMask=0022` for rootless dockerd |
| `test/valkey-acl-watch.test.sh` | (CI only) | fake docker + vps-monitor, synthetic ACL LOG |

## Install / update

As `otto_agent`, from a checkout of master:

```bash
bash deploy/monitor/install.sh                 # keeps an existing installations.conf
INSTALL_CONF=1 bash deploy/monitor/install.sh  # also replaces installations.conf
vps-restore-test                               # first restore test now (see below)
```

`install.sh` copies the two scripts, the conf (first time) and the four units,
runs `daemon-reload`, enables both timers and runs one check. State stays in
`~/.local/state/vps-monitor/` (alert file, ack offset, failure counters, last
restore-test success). Without a recorded restore test the check raises
`restore-test-stale:<inst>` at once, so run `vps-restore-test` right after the
first install.

Remove: `systemctl --user disable --now vps-monitor.timer vps-restore-test.timer`,
delete the four units, the two scripts, `~/.config/vps-monitor` and
`~/.local/state/vps-monitor`, then `systemctl --user daemon-reload`.

## Checks

| Key | Severity | Condition |
|---|---|---|
| `api-down:<inst>` | CRITICAL | `<api>/health` not 2xx in **2 consecutive** checks (10 s timeout) |
| `web-down:<inst>` | WARNING | web root not 2xx/3xx in 2 consecutive checks |
| `disk:vda4` | WARNING ≥ 80 %, CRITICAL ≥ 90 % | `df -P /` |
| `backup-stale:<inst>` | CRITICAL | newest `*.dump` in the backup dir ≥ 26 h old, or none |
| `backup-failed:<inst>` | CRITICAL | `Result` of the backup unit is not `success`. `consultancy-backup` fails the unit when the S3 upload or its read-back fails, so `success` = local dump + S3 read-back ok |
| `restore-test:<inst>` | CRITICAL | weekly restore test failed (raised by `vps-restore-test`) |
| `restore-test-stale:<inst>` | WARNING | no successful restore test for 8 days |

Only installations with a backup dir get the backup and restore checks. Demo
has no daily backup unit (synthetic data), so only its uptime is checked.

All settings can be overridden by environment (`VPS_MONITOR_DISK_WARN`,
`VPS_MONITOR_DISK_CRIT`, `VPS_MONITOR_FAILS`, `VPS_MONITOR_BACKUP_MAX_AGE_H`,
`VPS_MONITOR_REPEAT_H`, ...; see the head of the script). The tests use this.
Disk thresholds are tested by override, never by filling the disk.

## Alert file

`~/.local/state/vps-monitor/alerts.log`, one line per event:

```
<UTC time> <WARNING|CRITICAL|RESOLVED> <key> <message>
2026-12-19T07:23:08Z CRITICAL api-down:prod https://api.akkusstudio.com/health failed 2 consecutive checks (last HTTP 502)
2026-12-19T07:28:08Z RESOLVED api-down:prod back to normal
```

A key is written when it starts, when its severity changes (80 % → 90 %),
again every 6 h while it lasts, and once as `RESOLVED`. Messages hold URLs,
HTTP codes, percentages, file names and ages only: no database content, env
values or secrets.

```bash
vps-monitor pending      # new lines, then "#end <byte offset>"; prints NOTHING when nothing is new
vps-monitor ack <offset> # after the tasks exist; rotates the file to alerts.log.1 once fully acked and >256 KB
```

## Restore test

`vps-restore-test` (weekly, or by hand) for each installation with a backup dir:

1. newest dump in the backup dir; image of the installation's Postgres container;
2. `docker run --rm --network none --memory 384m --tmpfs /var/lib/postgresql:size=256m
   -e PGDATA=/var/lib/postgresql/restore-data --security-opt no-new-privileges --pids-limit 256`
   (PGDATA pinned inside the tmpfs, whatever the image's VOLUME) with trust auth: no network, so no password exists and no production
   credential is read; data lives in RAM only;
3. `pg_restore --no-owner --no-privileges --exit-on-error`, its messages
   discarded (they can quote table content);
4. checks: tables > 0 and `drizzle.__drizzle_migrations` > 0; the log gets
   counts (tables, migrations, rows) and timings only;
5. the container is removed on every exit path (trap) and its absence checked;
   at start, leftovers of a killed run (label `vps-restore-test=1`) are removed
   with `docker rm -f -v`.

Pass → `vps-monitor restore-ok <inst>` (resolves `restore-test:<inst>`).
Fail → `restore-test:<inst>` CRITICAL. Output: `journalctl --user -u vps-restore-test`.

**Rules (Aegis, AKK-1124):** never add queries that read row values, never
remove the `>/dev/null 2>&1` on `pg_restore`/`psql`, never add `set -x`; any
such change needs Aegis review. Adding a `cmp_<inst>` line to
`installations.conf` (a new installation under restore test) needs an Aegis
review first.

This tests that the dump restores. It is not the *Real restore* procedure in
`vps-deploy.md` (erasure-ledger replay, backend start), which stays Murat-only.

## Delivery: Relay's hourly routine

Option (b) of AKK-1116. The routine (Relay, hourly) does:

1. `ssh otto_agent@VPS '~/.local/bin/vps-monitor pending'`. **Empty output → finish at once.**
2. Group the lines by key. **Any WARNING/CRITICAL line in the batch counts,
   even when a RESOLVED for the same key follows it** (AKK-1246): such a key
   goes to step 3 with all its lines; the highest severity in the batch sets
   the severity. Only a key whose lines in the batch are all RESOLVED goes to
   step 4. Why: event-style alerts (`valkey-acl:*`) are emitted and cleared in
   the same round, so "newest line wins" would drop a real security hit.
3. WARNING/CRITICAL key: look for an open task (not done/cancelled) with label
   `vps-alert=<key>`. Found → comment the new lines there. None → create ONE
   task for Relay with that label.
   CRITICAL also: the same for Jarvis with label `vps-alert-jarvis=<key>`,
   asking for a short Turkish summary to Murat.
4. RESOLVED-only key: comment on the open task(s) of that key; Relay closes its
   own task after checking.
5. `vps-monitor ack <offset from #end>` only after every task/comment exists.
   A failed run leaves the lines pending, so the next run retries; the label
   lookup keeps that from creating duplicates.

## Paperclip stall alarm (AKK-1174)

Why: on 2026-12-20/21 Paperclip's run dispatcher stalled for ~30 h (AKK-1173).
Every alarm we had, including the delivery routine above, is a Paperclip
routine, so none of them ran. This check runs from a host timer instead.

| Item | Where |
|---|---|
| Script | `deploy/monitor/paperclip-stall-check` → `~/.local/bin/paperclip-stall-check` |
| Timer | `paperclip-stall-check.timer` (user unit, `*:2/15`, every 15 min) |
| Token | `~/.config/paperclip-stall-check/token`, mode 600, one line; **not present = timer stays disabled** |
| Config dir | `~/.config/paperclip-stall-check/`, mode 700, owned by otto_agent (script refuses otherwise) |
| Notify hook | `~/.config/paperclip-stall-check/notify` = `deploy/monitor/paperclip-stall-notify-brevo` (installed only when `brevo.conf` exists; refused if group/other-writable) |
| Brevo config | `brevo.conf` (`to=`, `from=`, optional `from_name=`) and `brevo-key` (dedicated Brevo API key), both mode 600 in the config dir |
| State | `~/.local/state/paperclip-stall-check/` |
| Tests | `bash deploy/monitor/test/paperclip-stall-check.test.sh` (CI) |

It does one read-only `GET /api/companies/<id>/heartbeat-runs?limit=1000&summary=true`
on `http://127.0.0.1:3100` (the Paperclip container's loopback port) and raises:

| Key | Severity | When |
|---|---|---|
| `paperclip-stall:queued` | CRITICAL | a run waited in `queued` > 60 min (from `createdAt`, or from `scheduledRetryAt` for retries; future retries skipped) |
| `paperclip-stall:no-start` | WARNING | newest `startedAt` > 120 min ago, **only 06:00–22:00 Europe/Berlin** |
| `paperclip-stall:api` | WARNING | 2 failed checks in a row: API not 200 (401 = token revoked), body not JSON, or not a run list (e.g. `{"error":...}`); the counter resets only after a run list was read |

Alerts go to `vps-monitor emit/clear` (so they also show up in the hourly
delivery once Paperclip recovers) **and** to the notify hook, called as
`notify <WARNING|CRITICAL|RESOLVED> <key> <message>` on start, severity change,
every 6 h while open, and on resolve. The hook is the only path that works
while Paperclip is stalled; without it this check is only a log.

**False positives.** Quiet nights have no runs, so `no-start` is not evaluated
22:00–06:00 Berlin; `queued` is checked around the clock (a queued run is
never normal for > 60 min). A long quiet daytime window (holidays, all
routines paused) can still trip `no-start`: acknowledge, or raise
`PCSC_NO_START_MAX_MIN` in a drop-in. With > 1000 runs queued the oldest
queued run may be outside the window; the alarm still fires, the age shown is
then a lower bound.

**Morning warning.** At 06:00 Berlin the `no-start` rule resumes while the
newest start can be ~8 h old (last run before 22:00), so it warns until the
first morning run starts. That is expected; it resolves by itself on the next
check after a run starts.

**Assumptions to confirm on the VPS before enabling:** the API honours
`limit=1000` and returns the newest runs first (otherwise a stalled queue
beyond the cap could be missed), and `python3` is >= 3.11 (`fromisoformat`
needs it for timestamps with odd fractional digits).

**Dry run** (changes nothing):

    paperclip-stall-check --input runs.json [--now <epoch>] --dry-run

**Data exposure (checked 2026-12-21, AKK-1176 #3).** `summary=true` still
returns per-run `contextSnapshot` (issue/task ids, wake reason) and the keys
`resultJson`, `error`, `stdoutExcerpt`, `stderrExcerpt` (null in the sample).
The script reads only `status`, `createdAt`, `scheduledRetryAt` and
`startedAt` and writes nothing else anywhere, but the token can read more.
This is waiting on Aegis's decision on AKK-1176.

**Token (AKK-1176).** Dedicated key `vps-stall-check` (never a key used
elsewhere). Key id, not value: _recorded here at install_. Create it and write
it straight into the file via stdin (never in a task, comment, shell history
or CI). Keep the config dir out of any home backup.

- **Rotate** every 90 days and on any suspicion: create a new key
  `vps-stall-check-<yyyymmdd>`, write it to `token.new` (mode 600) and
  `mv token.new token`, run `systemctl --user start paperclip-stall-check.service`
  and check for HTTP 200 in the journal, then revoke the old key id and update
  the key id above.
- **Revoke** when this check is retired, the VPS is decommissioned, or the key's
  owning agent is retired: `systemctl --user disable --now paperclip-stall-check.timer`,
  revoke the key id, delete `token`. A revoked key shows as `paperclip-stall:api` (401).

**E-mail hook.** One mail per alert start, severity change, 6-hourly repeat and
resolve, through Brevo's transactional API, to the address in `brevo.conf`.
The key goes in a mode-600 header file, never in argv. A failed send is logged
(`notify hook failed`) and retried at the next repeat.

**Unit hardening (open).** `ProtectSystem=strict`/`PrivateTmp` in a *user*
unit need user-namespace support on the VPS; try them on the host before
adding, so a failing sandbox cannot silence the alarm.

**Enable** (after the token is authorized): write the token file with mode 600,
`bash deploy/monitor/install.sh`, then `systemctl --user start paperclip-stall-check.service`
and check `journalctl --user -u paperclip-stall-check -n 20`.
Evidence to post (AKK-1176 #8): `stat` of dir and token, `curl` without token
→ 401, one real run → 200, and `grep -c Bearer` = 0 on the journal and `alerts.log`.
**Disable / roll back:** `systemctl --user disable --now paperclip-stall-check.timer`.

## Valkey ACL LOG watch (AKK-1227)

Valkey does not log AUTH failures (Aegis, AKK-1226 item 3). `valkey-acl-watch`
reads `ACL LOG 128` of each Valkey container every 15 minutes and raises
`valkey-acl:<inst>` WARNING through `vps-monitor emit` when entries are newer
than the last round. The entry alert is cleared right after it is emitted, so
each batch of new entries produces exactly one WARNING line (plus a RESOLVED
line) in the alert file; Relay's hourly routine turns it into a task (the
Delivery rule counts the WARNING even though the RESOLVED follows it) and
forwards **every** new entry to Aegis (AKK-1232: entries after the AKK-1224
rotation window, or from any source other than the backend/host, are findings).

| Item | Value |
|---|---|
| Instances | `prod=consultancy-valkey demo=demo-valkey` (`VALKEY_ACL_WATCH_INSTANCES`) |
| State | `~/.local/state/valkey-acl-watch/<inst>.last` (newest `timestamp-last-updated`, ms) |
| First run | records a baseline only, raises nothing |
| Read failure | `valkey-acl:<inst>` WARNING "cannot read ACL LOG", exit 1; cleared once readable |
| Look without changing anything | `valkey-acl-watch show` |

**No password in argv.** The script runs `docker exec <ctr> sh -c 'REDISCLI_AUTH="$VALKEY_PASSWORD" exec valkey-cli --no-auth-warning ACL LOG 128'`
with the single quotes intact, so `$VALKEY_PASSWORD` is expanded by the shell
*inside* the container from its own environment. ACL LOG holds no attempted
password: only reason, command, user, client address, count and times. The
test checks that a synthetic password in the caller's environment never
reaches docker's argv.

Remove: `systemctl --user disable --now valkey-acl-watch.timer`, delete the
two units, the script and `~/.local/state/valkey-acl-watch`, `daemon-reload`.

## umask 077 for otto_agent (AKK-1227)

Files created by this account must be private (Aegis, AKK-1226 item 1).
Non-login `ssh <host> <cmd>` does not read `~/.profile`, so the umask is set
in four places:

| Where | Setting | In repo |
|---|---|---|
| `~/.profile` | `umask 077 # AKK-1227` (end of file) | no, host dotfile |
| `~/.bashrc` | `umask 077 # AKK-1227` as line 2 (before the non-interactive `return`) | no, host dotfile |
| `~/.config/systemd/user/service.d/50-akk1227-umask.conf` | `UMask=0077` for every user service | `deploy/monitor/user-dropins/` |
| `~/.config/systemd/user/docker.service.d/50-akk1227-umask.conf` | `UMask=0022` for rootless dockerd only | `deploy/monitor/user-dropins/` |

dockerd keeps 0022 on purpose: it creates volume and rootfs directories that
the container users (postgres, valkey) must read; container processes get
their own umask from the runtime. The more specific `docker.service.d` drop-in
wins over the top-level `service.d` one.

`install.sh` installs both drop-ins and runs `daemon-reload`. A drop-in only
applies when the service next starts; `install.sh` does **not** restart dockerd
(that would stop every container). Check: `systemctl --user show docker -p UMask`
→ `0022`, `systemctl --user show vps-monitor -p UMask` → `0077`.

Rollback: delete the drop-in(s), `systemctl --user daemon-reload`.

### `as-user` wrapper (host-only, not in this repo)

`~/.local/bin/as-user` runs a command as `studio` or `studio-staging` with that
user's rootless Docker and systemd session through a sudo rule. It is not
managed by any repository (it belongs to the host's user setup, next to the
sudo rule), so it is documented here instead. AKK-1227 changed only its last
line so that the target command runs with umask 077:

```sh
exec sudo -n -u "$u" -H env -C "/home/$u" XDG_RUNTIME_DIR="/run/user/$uid" \
  DOCKER_HOST="unix:///run/user/$uid/docker.sock" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
  /bin/sh -c 'umask 077; exec "$@"' as-user "$@"
```

(On the host this is one line.) Before AKK-1227 the line ended in `... "$@"`
directly. The original is kept as `~/.local/bin/as-user.pre-akk1227`;
rollback: `cp -p ~/.local/bin/as-user.pre-akk1227 ~/.local/bin/as-user`.
Check: `as-user studio sh -c 'umask'` → `0077`. The sudo rule allows the target
user with any command, so wrapping in `/bin/sh -c` needs no sudoers change.
Do not edit the sudo rule or the studio users' own dotfiles from this account.
