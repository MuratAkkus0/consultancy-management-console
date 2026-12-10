# Firm onboarding: documents in the firm's own S3 bucket (AKK-811)

Design: AKK-807 `design` (A1, A4, A5, 3a), `design-b` (B4) and
`design-addendum-aegis` (Aegis review AKK-812; it wins where they differ). App side:
AKK-810 (storage provider, `STORAGE_MODE=firm`). This runbook is the kit we
use in a short call with a customer firm so that its student documents live
in **the firm's own AWS account** and our installation only gets narrow,
revocable access.

| File | What |
|---|---|
| `deploy/aws/firm/firm-bucket.cfn.yaml` | CloudFormation template the **firm** deploys in its own account: bucket + access role |
| `deploy/aws/test/templates.test.sh` | CI: cfn-lint, no wildcard resource, role only on `private/*`, trust = exact broker user + ExternalId, sessions 1 h, old versions <= 7 days, ACLs disabled (BucketOwnerEnforced), public access blocked, TLS only, region fixed, no account id or key in the kit; 25 known-bad variants must fail |
| `deploy/aws/test/check_firm_template.py` | the structural checks used by the test above |

Rules that hold for every step:

- **We create nothing in the firm's account.** The firm deploys the stack with
  its own admin. We never ask for, receive or store the firm's AWS
  credentials, and never log in to its console.
- **Any change in our own AWS account** (the broker identity below, its key)
  needs Murat's recorded authorization on the task. No spend without it.
- Verification uses a **synthetic file only** (a generated PDF with no
  personal data), never a real student document.
- No account ids, keys, ExternalIds or ARNs of a real firm go into the
  repository, a task comment or a document. They live only in the
  installation's GitHub environment secret `VPS_ENV_FILE`.

## What the template creates

Parameters: `BrokerPrincipalArn` (the exact ARN of our broker **IAM user**;
roles, account root and wildcards are rejected), `ExternalId`, `WebHost`,
`RetentionDays` (default 1095 = 3 years, `0` = off), `NoncurrentVersionDays`
(1-7, default 7), `AccessEnabled` (default `true`).
The stack can only be created in `eu-central-1` (a stack rule rejects any
other region).

- **Bucket** (kept when the stack is deleted: `DeletionPolicy: Retain`):
  public access blocked, ACLs disabled (bucket owner enforced), default
  encryption SSE-S3 (`AES256`, bucket key), versioning on, bucket policy
  denies plain HTTP and TLS older than 1.2, CORS only for
  `https://<WebHost>` (POST/GET/HEAD, for direct browser uploads).
- **Lifecycle on `private/`**: old (noncurrent) versions expire after
  `NoncurrentVersionDays` (at most 7 days, Aegis),
  expired delete markers are removed, unfinished multipart uploads are
  aborted after 1 day, and the optional **backstop** deletes any object
  `RetentionDays` after upload (design B4). The backstop catches a stopped
  retention job or a revoked role; it is not the primary deletion. It must be
  longer than the longest case plus the installation's document retention
  period (default 90 days after case closure, up to 730).
- **Role `consultancy-platform-documents`** (fixed name, so re-granting gives
  the same ARN): only our broker user (exact ARN) may assume it, and only with the
  firm's `ExternalId`; sessions last at most 1 hour. Permissions:
  `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:DeleteObjectVersion`
  on `<bucket>/private/*`; `s3:ListBucket` on the bucket with prefix
  `private/` only (so a missing object is a 404, not a 403). No
  `s3:GetBucketLocation`: the app's AWS SDK v3 client is created with an
  explicit region (`FIRM_S3_REGION`) and never asks for the bucket region.
  No `*` resource, no other bucket, no KMS, no IAM.
- **Outputs**: `BucketName`, `Region`, `RoleArn`.

One stack per firm account (the role name is fixed).

## Before the call (our side)

1. The firm has signed the AVV (Murat handles this one-to-one; AKK-808).
2. The installation for this firm exists and runs AKK-810 or later
   (`STORAGE_MODE=firm` support). Check: the backend `/health` reports a
   storage state. If it does not, stop: the app cannot use a firm bucket yet.
3. The **broker identity** for this installation exists in our account
   (proposal below; needs Murat's authorization the first time). The firm's
   stack fails with "Invalid principal" if the broker ARN does not exist yet.
4. Generate the firm's **ExternalId** (48 hex characters, unique per firm,
   never reused):

   ```bash
   openssl rand -hex 24
   ```

   Treat it like a password: it goes to the firm contact once (by a private
   channel, not in a ticket) and into `VPS_ENV_FILE`. Nowhere else. The app
   never logs or echoes it (errors, `/health`), and the env file on the host
   is mode `0600`.
5. Note the installation's web host (`APP_WEB_HOST`), for example
   `app.<firm-domain>`.
6. Agree `RetentionDays` with the firm (default 1095). The firm is the
   controller and decides.
7. The firm's participant can create CloudFormation stacks and IAM roles in
   its account (an administrator), and has chosen the account to use.

## The call (20 minutes)

| Min | Who | Step |
|---|---|---|
| 0-3 | us | What happens: "Your documents will be stored in an S3 bucket in **your** AWS account in Frankfurt. Our app gets a role that can only read, write and delete files in one folder of that bucket. You can switch that access off at any time; then uploads and downloads in the app stop until you switch it back on." |
| 3-5 | us | Send the template file and the four values: `BrokerPrincipalArn`, `ExternalId` (private channel), `WebHost`, `RetentionDays`. |
| 5-12 | firm | AWS console, region **Europe (Frankfurt) eu-central-1** -> CloudFormation -> Create stack -> Upload `firm-bucket.cfn.yaml`. Stack name e.g. `consultancy-documents`. Enter the four values, keep `AccessEnabled=true`. Tick "I acknowledge that AWS CloudFormation might create IAM resources with custom names". Create. Wait for `CREATE_COMPLETE` (about 1-2 minutes). |
| 12-13 | firm | Stack -> Outputs: send us `BucketName`, `Region`, `RoleArn` (not secret, but still a private channel). |
| 13-16 | us | Set the installation's `VPS_ENV_FILE` (below) and deploy through the normal deploy workflow. A production deploy needs its own recorded authorization; if there is none, finish the call after step 12 and do this later. |
| 16-19 | us + firm | Verification with a synthetic file (below). The firm watches its bucket in the S3 console. |
| 19-20 | us | Recap: how to revoke and re-grant (below), who to call, that deleting the stack keeps the bucket and the documents. |

### Settings for the installation

Add to the installation's `VPS_ENV_FILE` (GitHub environment secret; never
paste values into a task):

```bash
STORAGE_MODE=firm
FIRM_S3_BUCKET=<BucketName output>
FIRM_S3_REGION=eu-central-1
FIRM_S3_ROLE_ARN=<RoleArn output>
FIRM_S3_EXTERNAL_ID=<the ExternalId>
# Plus the broker user's key as a SEPARATE credential set (variable names
# from AKK-810's env example). AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY stay
# the own-bucket key for documents stored before the switch (design A6).
```

Existing installations keep `STORAGE_MODE=own` (our bucket, the default)
until the firm opts in. Moving existing documents is a separate step with the
migration script from AKK-810 (dry run first); it is not part of this call.

## Verification (synthetic file only)

1. Backend boot self-check: after the deploy, `/health` shows storage state
   `ok`. The self-check assumes the role and writes, reads and deletes a probe
   object under `private/_probe/`.
2. Create a synthetic PDF (no personal data), for example:

   ```bash
   printf '%%PDF-1.4\n%% synthetic onboarding test, no personal data\n' > onboarding-test.pdf
   ```

3. In the app, as a **test student account** of this installation, upload
   `onboarding-test.pdf` to a document request. Expect: upload succeeds.
   The firm sees a new object under `private/` in its bucket (S3 console),
   with "Server-side encryption: SSE-S3".
4. As the assigned test consultant, open/download the document. Expect: the
   file opens; the download URL points at the firm's bucket.
5. Delete the document in the app (or let the deletion worker run). Expect:
   the object disappears from the firm's normal listing; with "Show versions"
   the firm sees a delete marker and the old version (removed after
   `NoncurrentVersionDays`, at most 7 days, by the lifecycle).
6. The firm checks, in the S3 console, Permissions tab: "Block all public
   access: On", "Object Ownership: Bucket owner enforced (ACLs disabled)",
   bucket policy present (denies non-TLS), and the bucket is not public.
7. Recommend that the firm turns on **CloudTrail data events** for this
   bucket (see "Firm's audit trail" below).
8. Delete the test student account (and its data) from the installation.

Result to record on the onboarding task: date, installation, the three checks
(self-check `ok`, upload/download, delete) as pass/fail. No bucket name,
ARN or ExternalId in the task.

## Checklist

- [ ] AVV signed (Murat)
- [ ] Installation runs AKK-810+; `/health` shows a storage state
- [ ] Broker identity for this installation exists (authorized)
- [ ] ExternalId generated, sent by private channel, not stored elsewhere
- [ ] Stack `CREATE_COMPLETE` in `eu-central-1`
- [ ] Outputs received: `BucketName`, `Region`, `RoleArn`
- [ ] Broker policy allows exactly this `RoleArn` (authorized change)
- [ ] `VPS_ENV_FILE` updated; deploy authorized and done
- [ ] `/health` storage state `ok`
- [ ] Synthetic upload, download, delete pass; firm saw the object and the delete marker
- [ ] Test account and its data deleted
- [ ] Firm advised to enable CloudTrail data events on the bucket
- [ ] Broker key rotation date (90 days from creation) recorded on the task
- [ ] Firm knows how to revoke and re-grant
- [ ] Result recorded on the task (no identifiers)

## Revoking access (the firm)

The firm can end our access at any time, without asking us:

- **Normal way:** CloudFormation -> the stack -> Update -> "Use existing
  template" -> `AccessEnabled=false` -> Update. The role is deleted; the bucket
  and every document stay in the firm's account.
- **Emergency way:** IAM -> Roles -> `consultancy-platform-documents` ->
  Delete. Same effect immediately. (The stack then shows drift; see
  re-granting.)

What the app does (design A4):

- Within at most one credential lifetime (1 hour; usually within two
  5-minute re-probes) the storage state changes:
  - **`revoked`** only after **two consecutive** probes get `AccessDenied` on
    AssumeRole (one denial alone does not flip the state).
  - **`degraded`** if AssumeRole still works but S3 denies the call (the firm
    narrowed the role policy); the admin message says so specifically. A
    timeout or AWS 5xx is also `degraded` and is retried with backoff.
- While `revoked`: upload and download requests return **HTTP 503
  `STORAGE_UNAVAILABLE`** with a generic message. The response never contains
  a role ARN, bucket name or account id. Everything else in the app
  (login, messages, applications, appointments) keeps working.
- **No fallback to our bucket**: new files are never stored in our account
  instead.
- Uploads that were in progress stay `pending`; their cleanup waits until
  storage is `ok` again.
- Queued deletions (retention, user erasure) are kept and retried with a long
  backoff; they do not count toward the dead-letter limit. The alert says
  "storage revoked". The admin sees a banner; the health snapshot alerts Relay.
- **Erasure while revoked:** the database rows are deleted at once; the
  deletion queue keeps the object key and bucket; the erasure ledger records
  "storage deletion pending". If the state stays `revoked` for more than
  **7 days**, Relay gets a second alert.
- While access is revoked **our retention deletions cannot run** in the firm's
  bucket. The firm's lifecycle backstop (`RetentionDays`) still deletes old
  objects. This is stated in the AVV.

Relay's action on a `revoked` alert: confirm with the firm (through Jarvis)
that the revocation was intended; do not try to work around it. After 7 days
revoked: tell Jarvis that erasures are pending in the firm's bucket, so the
firm can delete those objects itself or re-grant access.

## Re-granting access

- After the normal way: Update the stack with `AccessEnabled=true`, "Use
  existing value" for `ExternalId` (it must stay the same). The role comes back
  with the same name and ARN.
- After the emergency way (role deleted by hand): Update the stack with
  `AccessEnabled=false`, then update again with `AccessEnabled=true`.
- If the firm only narrowed the role policy (state `degraded`), it restores
  the stack's template ("Use existing template", same parameters) or removes
  its hand-made change; drift detection on the stack shows the difference.
- Nothing changes on our side. At the next re-probe (at most 5 minutes) the
  state is `ok`, uploads and downloads work, queued deletions drain, and the
  ledger's "storage deletion pending" entries are completed.
- Check: `/health` storage state `ok`; the alert clears.

If the firm wants a **new** ExternalId (for example it was leaked), we
generate one, the firm updates the stack with it, and we update
`VPS_ENV_FILE` and deploy. Between the two steps uploads return 503.

## Firm's audit trail (advice to the firm)

We recommend that the firm turns on **CloudTrail data events** for the
document bucket (S3 data events, read and write, for this bucket only), in
addition to the management events CloudTrail records by default. Then the
firm sees every `GetObject`, `PutObject` and `DeleteObject` our role makes,
and every `AssumeRole` call with our broker user ARN. Data events are billed
by AWS in the firm's account (price per event; amount unknown to us); the firm
decides. This is advice, not a condition for onboarding.

Monitoring on our side: alerting on `AssumeRole` from unexpected source IPs
needs CloudTrail in **our** AWS account. That is a new service in our account
and needs Murat's recorded authorization; until then it does not exist. The
firm's own CloudTrail (above) shows the source IP of every call.

## Ending the contract

Revoke (above). The firm keeps the bucket and decides what to do with the
documents. Deleting the stack removes the role but keeps the bucket
(`DeletionPolicy: Retain`); the firm deletes the bucket itself if it wants to.
On our side: remove the role ARN from the broker policy (authorized change)
and set the installation back to `STORAGE_MODE=own` or retire it.

## Proposal: the broker identity in OUR account (not created)

Status: **proposal only.** Nothing has been created. Creating it is a change
in our AWS account and needs Murat's recorded authorization (design A1/A5).
Aegis reviews it with the role policy.

- **One dedicated broker user per installation**: IAM user
  `consultancy-<installation>-broker` under path `/app/`. It is a **new**
  user: never the installation's existing app (bucket) user or backup user,
  and existing AWS keys never become broker credentials (Aegis). One firm per
  installation, so a leaked broker key reaches only that firm's role. The
  firm's trust policy names this user's exact ARN.
- **Only `sts:AssumeRole`, only on that firm's exact role ARN.** One inline
  policy:

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "AssumeOnlyThisFirmsDocumentsRole",
        "Effect": "Allow",
        "Action": "sts:AssumeRole",
        "Resource": "arn:aws:iam::<firm-account-id>:role/consultancy-platform-documents"
      }
    ]
  }
  ```

  No S3, no IAM, no other STS action, no `*` resource, no wildcard in the
  ARN, no managed policy.
  The role ARN is filled in when the firm sends its outputs; until then the
  user can assume nothing.
- **Order:** create the user (without the policy, or with the policy and a
  placeholder that matches nothing) **before** the call, because the firm's
  trust policy must name an existing principal. Add the firm's role ARN after
  the call.
- **Two credential sets in `firm` mode** (design A6, Aegis): the
  installation keeps its existing own-bucket key for documents stored before
  the switch (legacy rows), and gets the broker key as a **separate** set for
  the firm bucket. The env variable names for the broker set are defined by
  AKK-810 (see its env example); they are never the same variables as the
  own-bucket key.
- **Credential:** netcup has no instance metadata, so the broker still needs
  one long-lived access key (design A1, option a). It goes only into
  `VPS_ENV_FILE`; never into a task, comment or document. The host env file
  is mode `0600`.
- **Key rotation every 90 days** (Aegis), and at once when a person with
  access leaves or a leak is suspected:
  1. Create a second access key for the broker user (IAM allows two).
  2. Put the new key into `VPS_ENV_FILE` and deploy (authorized deploy).
  3. Check `/health` storage state `ok` and, in IAM, "last used" on the new
     key.
  4. Deactivate the old key; after one day without errors, delete it.
  5. Record the date (never the key id) and the next due date on the task.
  The firm needs to do nothing: the role trusts the user, not the key.
- Every use shows up as `AssumeRole` in the firm's CloudTrail with our broker
  ARN and the ExternalId check.
- **Later (option b):** IAM Roles Anywhere with a host certificate gives
  short-lived credentials instead of a stored key (about 1-2 days of work,
  risks unknown). Not part of this kit; **revisit before the second firm**
  (Aegis).
- Cost in our account: IAM users and STS calls have no AWS charge as far as
  we know; exact pricing not verified (unknown).

## Not implemented: SSE-KMS key in the firm's account (design 3a)

Design 3a would have the firm's stack also create a KMS key, give the role
only `kms:GenerateDataKey` and `kms:Decrypt` on it, and pin `aws:kms` with
that key in the presigned upload policy; the firm could then disable the key
to make all stored documents unreadable at once. This is **not decided**
(Murat's decision D1) and **not built**: the template uses SSE-S3 (`AES256`)
and grants no KMS permission, and `templates.test.sh` fails if the default
encryption is changed to KMS. KMS cost per key and per request is unknown
(paid in the firm's account). If 3a is decided, it is a separate change to
this template, its tests and this runbook (estimate about 1.5 days).

## Real-account verification of this kit

The template is tested by lint and structure checks only. Deploying it once
in a real AWS account (recommended: a test account owned by Murat, with
synthetic data only) needs a recorded owner authorization on AKK-811. Result
of that check: unknown until it is done.
