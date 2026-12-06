# AWS templates, one installation per bucket (AKK-543)

Templates only: no keys, no account ids. Each installation (`prod`, `pilot`, …)
has **its own bucket and its own two IAM users**; every policy below is rendered
for that one bucket and names nothing else (no wildcard bucket, no `*`
resource). `deploy/aws/test/templates.test.sh` checks this in CI.

Creating a bucket, IAM users or keys is spend and a hard gate: Murat does it
(or Relay under the recorded authorisation on AKK-549). Agents never hold the
keys.

| File | Placeholders | Used for |
|---|---|---|
| `bucket-policy.template.json` | `__BUCKET__` | bucket policy: TLS only |
| `bucket-lifecycle.template.json` | — | 14 d `backups/postgres/`, 30 d `ledger/`, 27 d noncurrent `private/`, expired delete markers |
| `cors.template.json` | `__WEB_HOST__` | CORS: the installation's web host only (presigned POST uploads) |
| `app-iam-policy.template.json` | `__BUCKET__` | IAM user of the backend (`VPS_ENV_FILE`): `private/*` put/get/delete, list of `private/` |
| `backup-iam-policy.template.json` | `__BUCKET__` | IAM user of the backup job (`backup-s3.env`): new objects and read-back under `backups/postgres/` and `ledger/`; no list, no delete, no overwrite |

## New bucket (example: pilot)

Run with an admin profile; replace the names. Region `eu-central-1`.

```bash
B=<pilot bucket name>; WEB=<pilot web host>
aws s3api create-bucket --bucket "$B" --region eu-central-1 \
  --create-bucket-configuration LocationConstraint=eu-central-1
aws s3api put-public-access-block --bucket "$B" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-encryption --bucket "$B" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'
aws s3api put-bucket-versioning --bucket "$B" --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration --bucket "$B" \
  --lifecycle-configuration file://deploy/aws/bucket-lifecycle.template.json
sed "s/__BUCKET__/$B/g" deploy/aws/bucket-policy.template.json > /tmp/bp.json
aws s3api put-bucket-policy --bucket "$B" --policy file:///tmp/bp.json
sed "s/__WEB_HOST__/$WEB/g" deploy/aws/cors.template.json > /tmp/cors.json
aws s3api put-bucket-cors --bucket "$B" --cors-configuration file:///tmp/cors.json
```

Two IAM users, one inline policy each, rendered for `$B` only:

```bash
for u in app backup; do
  aws iam create-user --path /app/ --user-name "consultancy-<inst>-$u"
  sed "s/__BUCKET__/$B/g" "deploy/aws/$u-iam-policy.template.json" > "/tmp/$u.json"
  aws iam put-user-policy --user-name "consultancy-<inst>-$u" \
    --policy-name "consultancy-<inst>-$u" --policy-document "file:///tmp/$u.json"
done
```

The app key goes into the `VPS_ENV_FILE` secret of the installation's GitHub
environment; the backup key into `~cmp_<inst>/apps/consultancy-infra/backup-s3.env`
on the host (root writes it, owned by `cmp_<inst>`, mode 600). Neither is ever
pasted into a task, comment or document.

## Check: production names only the production bucket

Relay, read-only, for each prod IAM user:

```bash
aws iam list-user-policies --user-name <user>
aws iam get-user-policy --user-name <user> --policy-name <policy> \
  --query PolicyDocument --output json | grep -n 'arn:aws:s3' 
aws iam list-attached-user-policies --user-name <user>   # expect none
```

Every `arn:aws:s3:::` line must name the prod bucket (or its objects); no
`arn:aws:s3:::*`, no other bucket, no attached managed policy such as
`AmazonS3FullAccess`.
