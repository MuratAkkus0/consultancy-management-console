#!/usr/bin/env bash
#
# Checks the AWS templates in deploy/aws (AKK-543, item 4 criterion 4): every
# policy names only the one installation's bucket ARN (no wildcard bucket, no
# "*" resource, no Allow of s3:*), CORS allows only that installation's web
# host, and no file holds a key. Renders each template for a sample bucket.
# Needs python3 (present on ubuntu-latest and the self-hosted runner image).
#
#   bash deploy/aws/test/templates.test.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() {
  echo "FAIL - $1" >&2
  FAILS=$((FAILS + 1))
}

BUCKET="example-pilot-documents"
WEB="app.pilot.example.test"

for t in "$DIR"/*.template.json; do
  name="$(basename "$t")"
  sed -e "s/__BUCKET__/$BUCKET/g" -e "s/__WEB_HOST__/$WEB/g" "$t" > "$WORK/$name"
  if grep -q '__[A-Z_]*__' "$WORK/$name"; then
    fail "$name: unrendered placeholder"
    continue
  fi
  if grep -qE 'AKIA[0-9A-Z]{12,}|SecretAccessKey|aws_secret|AccessKeyId' "$t"; then
    fail "$name: contains a key or key field"
    continue
  fi
  if out="$(python3 - "$WORK/$name" "$BUCKET" "$WEB" << 'PY'
import json, sys
path, bucket, web = sys.argv[1:4]
doc = json.load(open(path))
problems = []
arn = "arn:aws:s3:::" + bucket
for st in doc.get("Statement", []):
    res = st.get("Resource", [])
    res = [res] if isinstance(res, str) else res
    if not res:
        problems.append("statement without Resource")
    for r in res:
        if r != arn and not r.startswith(arn + "/"):
            problems.append("resource outside the bucket: " + r)
        if "*" in r.split(":::", 1)[-1].split("/", 1)[0]:
            problems.append("wildcard in the bucket name: " + r)
    acts = st.get("Action", [])
    acts = [acts] if isinstance(acts, str) else acts
    if st.get("Effect") == "Allow" and any(a in ("*", "s3:*") for a in acts):
        problems.append("Allow of all actions")
    if st.get("Effect") == "Allow" and "Principal" in st:
        problems.append("Allow with a Principal (public grant)")
for rule in doc.get("CORSRules", []):
    for o in rule.get("AllowedOrigins", []):
        if o != "https://" + web:
            problems.append("CORS origin other than the web host: " + o)
print("; ".join(problems))
sys.exit(1 if problems else 0)
PY
  )"; then
    pass "$name: valid JSON, only $BUCKET (and its objects), no wildcard bucket, no key"
  else
    fail "$name: $out"
  fi
done

# The two IAM users must not overlap: the app never reaches backups/ledger,
# the backup user never reaches private/.
if grep -q 'backups\|ledger' "$WORK/app-iam-policy.template.json"; then
  fail "app policy reaches backups/ or ledger/"
else
  pass "app policy: private/ only (no backups/, no ledger/)"
fi
if grep -q 'private' "$WORK/backup-iam-policy.template.json"; then
  fail "backup policy reaches private/"
else
  pass "backup policy: backups/postgres/ and ledger/ only (no private/)"
fi
if grep -q '"s3:DeleteObject"\|"s3:ListBucket"' "$WORK/backup-iam-policy.template.json"; then
  fail "backup policy can delete or list"
else
  pass "backup policy: cannot delete or list"
fi

# --- Firm-owned bucket kit (AKK-811): deploy/aws/firm/firm-bucket.cfn.yaml ---
# cfn-lint (pinned) plus check_firm_template.py: no wildcard resource, role
# limited to private/*, trust = broker principal + ExternalId, region fixed to
# eu-central-1, bucket settings; then known-bad variants must all be rejected.
# cfn-lint is installed into $WORK (venv, else pip --target), never globally.
# The install needs PyPI; a missing cfn-lint is a failure, not a skip.
CFN_LINT_VERSION="1.62.0"
FIRM_TPL="$DIR/firm/firm-bucket.cfn.yaml"
CHECKER="$DIR/test/check_firm_template.py"
FIRM_PY=""
if python3 -m venv "$WORK/venv" > /dev/null 2>&1 \
  && "$WORK/venv/bin/python" -m pip install -q --disable-pip-version-check \
    "cfn-lint==$CFN_LINT_VERSION" > "$WORK/pip.log" 2>&1; then
  FIRM_PY="$WORK/venv/bin/python"
elif python3 -m pip install -q --disable-pip-version-check --target "$WORK/pylib" \
  "cfn-lint==$CFN_LINT_VERSION" > "$WORK/pip.log" 2>&1; then
  FIRM_PY="python3"
  export PYTHONPATH="$WORK/pylib${PYTHONPATH:+:$PYTHONPATH}"
fi
if [ -z "$FIRM_PY" ]; then
  tail -5 "$WORK/pip.log" >&2 2> /dev/null || true
  fail "firm template: could not install cfn-lint $CFN_LINT_VERSION (needs python3-venv or pip, and PyPI)"
else
  if out="$("$FIRM_PY" -c 'import sys; from cfnlint.runner import main; sys.exit(main())' --regions eu-central-1 -- "$FIRM_TPL" 2>&1)"; then
    pass "firm template: cfn-lint $CFN_LINT_VERSION clean"
  else
    fail "firm template: cfn-lint: $out"
  fi
  if out="$("$FIRM_PY" -B "$CHECKER" "$FIRM_TPL" 2>&1)"; then
    pass "firm template: no wildcard resource, role on private/* only, trust = broker + ExternalId, eu-central-1 only, bucket hardened"
  else
    fail "firm template: $out"
  fi
  if out="$("$FIRM_PY" -B "$CHECKER" --mutations "$FIRM_TPL" 2>&1)"; then
    pass "firm template checks bite: $out"
  else
    fail "firm template checks: $out"
  fi
fi

# No account id, key or secret in the firm kit or its runbook (placeholders only).
KIT=("$DIR/firm" "$DIR/../../docs/runbooks/firm-onboarding.md")
if grep -rnE '(^|[^0-9])[0-9]{12}([^0-9]|$)|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|aws_secret_access_key|SecretAccessKey' \
  "${KIT[@]}" > "$WORK/kit-secrets.txt" 2>&1; then
  fail "firm kit contains an account id or key: $(cut -d: -f1,2 "$WORK/kit-secrets.txt" | tr '\n' ' ')"
elif [ ! -f "$DIR/../../docs/runbooks/firm-onboarding.md" ]; then
  fail "docs/runbooks/firm-onboarding.md is missing"
else
  pass "firm kit: no account id, no key"
fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all AWS template tests passed"
