# Runbook: S3 deletion queue and dead letters

Covers the `s3_deletion_queues` table, the in-process worker that drains it,
and the hourly dead-letter check. This is the GDPR/KVKK right-to-erasure path:
document bytes of a deleted account must be gone **within 30 days**.

## How it works

- Account or document deletion inserts one row per S3 object key into
  `s3_deletion_queues`.
- The worker in the API process (`src/modules/documents/s3_deletion_worker.*`,
  log module `s3-deletion-worker`) runs every 60 s. It deletes the object and
  then the row. On failure it sets `attempts + 1`, `last_error`, and a backoff
  of 2, 4, 8, 16 min. Off when `S3_DELETION_WORKER_ENABLED=false`.
- A row with `attempts >= 5` (`MAX_ATTEMPTS`) is a **dead letter**. The worker
  never claims it again, so its S3 object is never deleted.
- The bucket is versioned. `DeleteObject` only adds a delete marker, and a
  lifecycle rule removes noncurrent versions after 27 days. The worst case is
  about 29 days from the delete call, so **a dead letter has less than one day
  of slack** before the 30-day promise is at risk.

## The alert

`deploy/systemd/` holds three systemd **user** units, installed for each
installation's own user `cmp_<inst>` (see `docs/runbooks/vps-deploy.md`):

| Unit | Role |
|---|---|
| `consultancy-s3-deadletter-check.timer` | hourly (`Persistent=true`, up to 5 min jitter) |
| `consultancy-s3-deadletter-check.service` | runs `node dist/jobs/check-s3-deletion-deadletters.js` with the backend's env files |
| `consultancy-s3-deadletter-alert.service` | `OnFailure=` target: appends a timestamp line to `~/.local/state/consultancy/s3-deadletter-alerts.log` |

The check logs one JSON line to journald with a **count only**. It never logs
object keys, row ids or error messages, because object keys contain user ids.

| Exit | Meaning | Log line (module `s3-deletion-deadletter-check`) |
|---|---|---|
| 0 | no dead letters | info: `deadLetters: 0` |
| 3 | dead letters found | error: `deadLetters: N` |
| 2 | the count query failed (DB down, wrong credentials) | error: `reason: <error class>` |
| 1 | Node gave up before the check ran (invalid `.env`, missing `dist/jobs/...` after a rollback to an older release) | stderr |

No notification channel exists on the host yet (the backup job uses the same
marker-file pattern). **The signal is the failed unit plus the marker file.**
When a channel exists, replace the `ExecStart` of the alert unit.

**Who checks:** the DevOps owner (Relay), in the daily 07:45 system and
release health check, through the operator status key only (AKK-543, F5).
Agents have no shell in any installation; the status line is all they see:

```bash
ssh -i <ops key> -p 2003 cmp_ops@<vps>      # one JSON line per installation
```

Act when, for any installation, `"backend":{… "deadletter_check_failed":true}`
or `"deadletter_alerts_24h"` is above 0, or `"storage_state":"revoked"` or
`"storage_alerts_24h"` is above 0 (firm storage revoked; the hourly
`consultancy-storage-check.timer` exits 3, or 4 after 7 days, and
`consultancy-storage-alert.service` appends to
`~/.local/state/consultancy/storage-alerts.log`). The line holds counts and states
only: no keys, row ids or error texts. Then hand the triage below to Murat.

The same check from inside the installation (Murat, as `cmp_<inst>`, see
*Working as an installation user* in `vps-deploy.md`):

```bash
systemctl --user is-failed consultancy-s3-deadletter-check.service    # "failed" = act
tail -n 5 ~/.local/state/consultancy/s3-deadletter-alerts.log      # new lines since yesterday = act
```

### Install

No manual step: `deploy/remote-release.sh` installs the three units on every
backend deploy (only when they changed) and enables the timer once the new
release is live and healthy.

Disable: `systemctl --user disable --now consultancy-s3-deadletter-check.timer`.
The next deploy enables it again; to keep it off, remove the `enable` step from
`remote-release.sh` in a reviewed change.

## Triage

**Murat-only** (AKK-543, F5): triage reads the queue (object keys hold user
ids) and the requeue changes data, so it runs as the affected installation's
user, by root. No agent key can reach the database. A break-glass grant to an
operator must be recorded with an end time.

All SQL below runs on the VPS against that installation's database:

```bash
docker exec -it consultancy-postgres psql -U consultancy consultancy
```

Read-only queries are safe at any time. The `UPDATE` in "Requeue" changes
production data and follows the normal production-change authorization.

**1. What did the check say?**

```bash
systemctl --user status consultancy-s3-deadletter-check.service --no-pager
journalctl --user -u consultancy-s3-deadletter-check.service --since -1d -o cat
```

Exit 2 or 1 means the check is broken, not the queue. Fix the DB connection or
`.env`, then run `systemctl --user start consultancy-s3-deadletter-check.service`.

**2. Queue overview (counts only):**

```sql
SELECT count(*) FILTER (WHERE attempts >= 5) AS dead_letters,
       count(*) FILTER (WHERE attempts < 5)  AS pending,
       count(*)                              AS total,
       min(created_at) FILTER (WHERE attempts >= 5) AS oldest_dead_letter_queued_at
FROM s3_deletion_queues;
```

**3. Why did they fail?** This shows the error text, not the keys. Don't paste
the output into tickets if it contains object keys.

```sql
SELECT left(last_error, 120) AS error, count(*) AS rows, max(updated_at) AS last_seen
FROM s3_deletion_queues
WHERE attempts >= 5
GROUP BY 1
ORDER BY rows DESC;
```

Typical causes:

| `last_error` | Cause | Fix before requeue |
|---|---|---|
| `AccessDenied` | the IAM user lost `s3:DeleteObject` on the bucket | restore the policy (AWS, needs authorization) |
| `NoSuchBucket`, `PermanentRedirect` | wrong `AWS_STUDENT_DOCUMENTS_BUCKET_NAME` or `AWS_REGION` | fix the `VPS_ENV_FILE` secret, redeploy |
| `InvalidAccessKeyId`, `SignatureDoesNotMatch`, `ExpiredToken` | rotated or wrong credentials | fix the `VPS_ENV_FILE` secret, redeploy |
| timeouts, `ECONNRESET`, `SlowDown`, 5xx | transient network or S3 trouble | none, just requeue |

S3 `DeleteObject` on a key that no longer exists succeeds, so a "missing
object" never produces a dead letter.

**4. Requeue.** Do this only after the cause is fixed. Otherwise the rows
dead-letter again within about 30 minutes.

```sql
BEGIN;
UPDATE s3_deletion_queues SET attempts = 0, next_attempt_at = now() WHERE attempts >= 5;
-- check the reported row count matches dead_letters from step 2, then:
COMMIT;
```

The worker claims the rows on its next 60 s tick.

**5. Verify:**

```bash
journalctl --user -u consultancy-backend.service --since -10min -o cat | grep '"module":"s3-deletion-worker"'
# expect: "s3 deletion queue processed" with "processed":N, and no new
#         "gave up; row left as dead letter" lines
systemctl --user start consultancy-s3-deadletter-check.service
systemctl --user is-failed consultancy-s3-deadletter-check.service   # expect "active" or "inactive", not "failed"
```

Then re-run the query from step 2. Expect `dead_letters = 0`.

## When to escalate

The 30-day budget leaves less than one day for dead letters, so treat every
alert as same-day work.

- **Immediately:** to the backend/CTO owner (technical cause), when step 3
  shows a cause you cannot fix with a requeue: IAM, bucket, region, credentials
  or code.
- **Immediately:** to the security/privacy owner as well, when any dead letter
  was queued more than 24 h ago (`oldest_dead_letter_queued_at`), or when rows
  dead-letter again after a requeue. The 30-day erasure promise may be missed
  for those objects.
- **Next business day:** to the backend owner, when the check itself keeps
  failing with exit 1 or 2 for more than 24 h. In that case no one is watching
  the queue.

Do not delete dead-letter rows to silence the alert. The row is the only
record that the S3 object still has to be deleted.

## Kill switch

`S3_DELETION_WORKER_ENABLED=false` in the installation's `.env`, followed by
`systemctl --user restart consultancy-backend.service` (Murat, as the
installation user), stops the worker. Every deploy rewrites
`~/apps/consultancy-backend/shared/.env` from the `VPS_ENV_FILE` secret of the
installation's GitHub environment (`production` / `pilot`). A hand edit on the host therefore only lasts until the next
deploy, so make the same change in the secret. Rows keep queuing and are drained after
it is re-enabled. The check keeps running and still reports dead letters.

## Firm-owned bucket: blocked rows (AKK-810)

Rows carry a `bucket` (null = this installation's own bucket). When the firm
removes our access (`GET /health/storage` shows `revoked`), deletions for the
firm's bucket cannot run. The worker then keeps the row, sets
`blocked_reason = 'storage_unavailable'`, retries every 30 min and does **not**
count the attempt, so these rows never become dead letters and the check stays
green. The signal is the storage state, not this queue: the app logs an error
once the state has been `revoked` for more than 7 days.

After the firm re-grants access (same role ARN and ExternalId) the next probe
(at most 5 min) returns `ok` and the rows drain on their next retry. The
document migration is `npm run documents:migrate-to-firm`
(`scripts/migrate-documents-to-firm-bucket.ts`): dry run by default, `--apply`
copies, verifies SHA-256 + size, switches the row and queues the old object.

### Queue rows are per (key, bucket)

After a migration the same key exists in the own and the firm bucket, so
`s3_deletion_queues` is unique on `(object_key, bucket)` (`NULL` = own bucket,
`NULLS NOT DISTINCT`). A pending own-bucket row therefore never hides the
firm-bucket deletion of the same document. Account erasure and hard delete
queue each object with the bucket of its row.

### Role policy the app needs in the firm account

`s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:DeleteObjectVersion` on
`<bucket>/private/*` (this includes the probe prefix `private/_probe/`), and
`s3:ListBucket` on the bucket with prefix `private/`. Without `s3:ListBucket`
S3 answers 403 instead of 404 for a missing object, and the app reports that
as a generic 503 and state `degraded`, not "document not found".
