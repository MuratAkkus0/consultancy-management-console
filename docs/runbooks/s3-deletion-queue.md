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

`deploy/s3-deletion-deadletters/` holds three systemd units:

| Unit | Role |
|---|---|
| `consultancy-s3-deadletter-check.timer` | hourly (`Persistent=true`, up to 5 min jitter) |
| `consultancy-s3-deadletter-check.service` | runs `node dist/jobs/check-s3-deletion-deadletters.js` as `deploy` with the app's `.env` |
| `consultancy-s3-deadletter-alert.service` | `OnFailure=` target: appends a timestamp line to `/var/log/consultancy-s3-deadletter-alerts.log` |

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

**Who checks:** the DevOps owner, in the daily 07:45 system and release health
check. Until that role has access to this host, the person holding VPS access
runs the same two commands:

```bash
systemctl is-failed consultancy-s3-deadletter-check.service   # "failed" = act
sudo tail -n 5 /var/log/consultancy-s3-deadletter-alerts.log  # new lines since yesterday = act
```

### Install (once, after a deploy that contains the check)

```bash
sudo bash /srv/consultancy-backend/current/deploy/s3-deletion-deadletters/install.sh
```

The script refuses to install if the live release has no
`dist/jobs/check-s3-deletion-deadletters.js`. It enables the timer and runs the
check once. Later deploys need no re-install.

Uninstall: `sudo systemctl disable --now consultancy-s3-deadletter-check.timer`,
then remove the three unit files from `/etc/systemd/system` and run
`sudo systemctl daemon-reload`.

## Triage

All SQL below runs on the VPS against the production database:

```bash
sudo -u postgres psql consultancy
```

Read-only queries are safe at any time. The `UPDATE` in "Requeue" changes
production data and follows the normal production-change authorization.

**1. What did the check say?**

```bash
systemctl status consultancy-s3-deadletter-check.service --no-pager
journalctl -u consultancy-s3-deadletter-check.service --since -1d -o cat
```

Exit 2 or 1 means the check is broken, not the queue. Fix the DB connection or
`.env`, then run `sudo systemctl start consultancy-s3-deadletter-check.service`.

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
journalctl -u consultancy-backend.service --since -10min -o cat | grep '"module":"s3-deletion-worker"'
# expect: "s3 deletion queue processed" with "processed":N, and no new
#         "gave up; row left as dead letter" lines
sudo systemctl start consultancy-s3-deadletter-check.service
systemctl is-failed consultancy-s3-deadletter-check.service   # expect "active" or "inactive", not "failed"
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

`S3_DELETION_WORKER_ENABLED=false` in the production `.env`, followed by
`sudo systemctl restart consultancy-backend.service`, stops the worker. Every
deploy rewrites `/srv/consultancy-backend/shared/.env` from the `VPS_ENV_FILE`
GitHub secret. A hand edit on the host therefore only lasts until the next
deploy, so make the same change in the secret. Rows keep queuing and are drained after
it is re-enabled. The check keeps running and still reports dead letters.
