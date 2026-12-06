#!/usr/bin/env bash
#
# Tests for deploy/infra/consultancy-backup, ledger part (AKK-542, fix-plan §2
# F7 test 6 at repository level): after each dump, a ledger/<dump>.jsonl
# object goes to the SAME installation's bucket and nowhere else.
#
# docker and curl are replaced by fakes on PATH: no container, no network, no
# AWS. The fake curl stores uploads under $WORK/s3/<host>/<key> and answers
# the read-back HEAD from them. Needs GNU coreutils (CI: ubuntu-latest).
#
#   bash deploy/infra/test/consultancy-backup.test.sh
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")/.." && pwd)/consultancy-backup"
WORK="$(mktemp -d)"
trap 'chmod -R u+rwX "$WORK" 2>/dev/null; rm -rf "$WORK"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1" >&2; FAILS=$((FAILS + 1)); }

# --- fakes -------------------------------------------------------------------
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
  inspect) echo healthy ;;
  exec)
    if [[ " $* " == *" pg_dump "* ]]; then printf 'PGDMP-fake-dump\n'; fi
    if [[ " $* " == *" pg_restore "* ]]; then cat > /dev/null; fi
    ;;
esac
FAKE
cat > "$WORK/bin/curl" <<'FAKE'
#!/usr/bin/env bash
# Minimal stand-in for the two curl calls consultancy-backup makes.
cat > /dev/null # the credentials arrive on stdin (--config -)
upload="" output="" writeout="" head="" url=""
while [ $# -gt 0 ]; do
  case "$1" in
    --upload-file) upload="$2"; shift ;;
    --output) output="$2"; shift ;;
    --write-out) writeout="$2"; shift ;;
    --head) head=1 ;;
    -H|--config|--proto|--connect-timeout|--max-time|--aws-sigv4|--retry|--retry-delay) shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
rest="${url#https://}"
store="$FAKE_S3/${rest%%/*}/${rest#*/}"
if [ -n "$upload" ]; then
  echo "PUT $url" >> "$FAKE_S3/requests.log"
  mkdir -p "$(dirname "$store")"
  cp "$upload" "$store"
  : > "$output"
  [ -n "$writeout" ] && printf 200
  exit 0
fi
if [ -n "$head" ]; then
  echo "HEAD $url" >> "$FAKE_S3/requests.log"
  [ -f "$store" ] || exit 22
  printf 'HTTP/1.1 200 OK\r\nContent-Length: %s\r\nx-amz-server-side-encryption: AES256\r\nx-amz-checksum-sha256: %s\r\n\r\n' \
    "$(stat -c %s "$store")" "$(openssl dgst -sha256 -binary "$store" | base64 -w0)"
  exit 0
fi
exit 2
FAKE
chmod +x "$WORK/bin/docker" "$WORK/bin/curl"

# One installation = one HOME with its own backup-s3.env and ledger.
make_home() {
  local home="$WORK/$1" bucket="$2"
  mkdir -p "$home/apps/consultancy-infra" "$home/state"
  chmod 700 "$home/state"
  printf '%s\n' \
    "AWS_ACCESS_KEY_ID=AKIAFAKEFAKEFAKE0000" \
    "AWS_SECRET_ACCESS_KEY=fake-secret-for-tests" \
    "BACKUP_S3_BUCKET=$bucket" \
    "BACKUP_S3_REGION=eu-central-1" \
    "BACKUP_S3_PREFIX=backups/postgres/" > "$home/apps/consultancy-infra/backup-s3.env"
  chmod 600 "$home/apps/consultancy-infra/backup-s3.env"
  echo "$home"
}

run_backup() {
  local home="$1" s3="$2"
  mkdir -p "$s3"
  HOME="$home" FAKE_S3="$s3" PATH="$WORK/bin:$PATH" bash "$SCRIPT" > "$s3/out.log" 2>&1
}

L1='{"v":1,"ts":"2026-12-06T10:00:00.000Z","userId":"0b5c4a0e-6f2c-4c3e-9a51-3f1f1b2a7c01","role":"student","action":"anonymize"}'
L2='{"v":1,"ts":"2026-12-06T11:00:00.000Z","userId":"7d0c9e3a-1b2c-4d5e-8f60-718293a4b5c6","role":"consultant","action":"anonymize"}'

# --- 1. dump + ledger go to this installation's bucket only ------------------
PROD="$(make_home prod prod-bucket-test)"
PILOT="$(make_home pilot pilot-bucket-test)"
printf '%s\n%s\n' "$L1" "$L2" > "$PROD/state/erasure-ledger.jsonl"
printf '%s\n' "$L2" > "$PILOT/state/erasure-ledger.jsonl"
chmod 600 "$PROD/state/erasure-ledger.jsonl" "$PILOT/state/erasure-ledger.jsonl"

if run_backup "$PROD" "$WORK/s3-prod" && run_backup "$PILOT" "$WORK/s3-pilot"; then
  pass "backup runs succeed"
else
  fail "backup run failed: $(cat "$WORK"/s3-*/out.log)"
fi

check_installation() {
  local name="$1" bucket="$2" other="$3" s3="$4" ledger="$5"
  local dump puts
  dump="$(find "$WORK/$name/backups/consultancy" -name 'consultancy-*.dump' -printf '%f\n')"
  puts="$(grep '^PUT ' "$s3/requests.log" | sort)"
  local expected
  expected="$(printf 'PUT https://%s.s3.eu-central-1.amazonaws.com/backups/postgres/%s\nPUT https://%s.s3.eu-central-1.amazonaws.com/ledger/%s.jsonl\n' \
    "$bucket" "$dump" "$bucket" "${dump%.dump}" | sort)"
  if [ "$puts" = "$expected" ]; then
    pass "$name: exactly the dump and ledger/${dump%.dump}.jsonl, both in $bucket"
  else
    fail "$name: unexpected uploads:\n$puts\nexpected:\n$expected"
  fi
  if grep -q "$other" "$s3/requests.log"; then
    fail "$name: a request reached $other"
  else
    pass "$name: no request to the other installation's bucket ($other)"
  fi
  if cmp -s "$s3/$bucket.s3.eu-central-1.amazonaws.com/ledger/${dump%.dump}.jsonl" "$ledger"; then
    pass "$name: the uploaded ledger copy equals the ledger"
  else
    fail "$name: the uploaded ledger copy differs from the ledger"
  fi
  if [ -z "$(find "$WORK/$name/backups" -name '*.jsonl')" ] &&
    [ -z "$(find "$WORK/$name/state/ledger-upload" -type f)" ]; then
    pass "$name: no ledger copy left in the dump folder or the upload folder"
  else
    fail "$name: a ledger copy was left behind"
  fi
}
check_installation prod prod-bucket-test pilot-bucket-test "$WORK/s3-prod" "$PROD/state/erasure-ledger.jsonl"
check_installation pilot pilot-bucket-test prod-bucket-test "$WORK/s3-pilot" "$PILOT/state/erasure-ledger.jsonl"

# --- 2. no ledger yet: an empty ledger object is uploaded --------------------
EMPTY="$(make_home empty empty-bucket-test)"
if run_backup "$EMPTY" "$WORK/s3-empty"; then
  obj="$(find "$WORK/s3-empty/empty-bucket-test.s3.eu-central-1.amazonaws.com/ledger" -name '*.jsonl')"
  if [ -n "$obj" ] && [ ! -s "$obj" ]; then
    pass "missing ledger: an empty ledger object is uploaded"
  else
    fail "missing ledger: no empty ledger object"
  fi
else
  fail "missing ledger: run failed: $(cat "$WORK/s3-empty/out.log")"
fi

# --- 3. a line cut off mid-append is not copied -------------------------------
TORN="$(make_home torn torn-bucket-test)"
printf '%s\n{"v":1,"ts":"2026-12-06T12' "$L1" > "$TORN/state/erasure-ledger.jsonl"
if run_backup "$TORN" "$WORK/s3-torn"; then
  obj="$(find "$WORK/s3-torn/torn-bucket-test.s3.eu-central-1.amazonaws.com/ledger" -name '*.jsonl')"
  if [ "$(cat "$obj")" = "$L1" ] && [ "$(tail -c 1 "$obj" | od -An -tx1 | tr -d ' ')" = "0a" ]; then
    pass "torn last line: dropped from the copy, complete lines kept"
  else
    fail "torn last line: copy is '$(cat "$obj")'"
  fi
else
  fail "torn last line: run failed: $(cat "$WORK/s3-torn/out.log")"
fi

# --- 4. an unreadable ledger fails the run (after the dump upload) -----------
if [ "$(id -u)" -ne 0 ]; then
  LOCKED="$(make_home locked locked-bucket-test)"
  printf '%s\n' "$L1" > "$LOCKED/state/erasure-ledger.jsonl"
  chmod 000 "$LOCKED/state/erasure-ledger.jsonl"
  if run_backup "$LOCKED" "$WORK/s3-locked"; then
    fail "unreadable ledger: the run succeeded"
  else
    if grep -q '/backups/postgres/' "$WORK/s3-locked/requests.log" &&
      ! grep -q '/ledger/' "$WORK/s3-locked/requests.log"; then
      pass "unreadable ledger: run fails, the dump was still uploaded"
    else
      fail "unreadable ledger: unexpected requests"
    fi
  fi
else
  echo "skip - unreadable ledger (running as root)"
fi

# --- 5. a bucket that is not the installation's own is refused (AKK-543) ----
# The conf of the installation names prod-bucket-test; this home's
# backup-s3.env points at another bucket. Nothing may be uploaded.
WRONG="$(make_home wrong pilot-bucket-test)"
printf 'CMP_USER=cmp_prod\nS3_BUCKET=prod-bucket-test\n' > "$WORK/prod.conf"
mkdir -p "$WORK/s3-wrong"
if HOME="$WRONG" FAKE_S3="$WORK/s3-wrong" CONSULTANCY_BACKUP_CONF="$WORK/prod.conf" PATH="$WORK/bin:$PATH" \
  bash "$SCRIPT" > "$WORK/s3-wrong/out.log" 2>&1; then
  fail "foreign bucket: the run succeeded"
elif [ -s "$WORK/s3-wrong/requests.log" ]; then
  fail "foreign bucket: S3 was contacted: $(cat "$WORK/s3-wrong/requests.log")"
elif grep -q "not this installation's bucket" "$WORK/s3-wrong/out.log"; then
  pass "foreign bucket: refused before any S3 request"
else
  fail "foreign bucket: unexpected output: $(cat "$WORK/s3-wrong/out.log")"
fi
# The matching conf lets the same run through.
printf 'CMP_USER=cmp_pilot\nS3_BUCKET=pilot-bucket-test\n' > "$WORK/pilot.conf"
mkdir -p "$WORK/s3-right"
if HOME="$WRONG" FAKE_S3="$WORK/s3-right" CONSULTANCY_BACKUP_CONF="$WORK/pilot.conf" PATH="$WORK/bin:$PATH" \
  bash "$SCRIPT" > "$WORK/s3-right/out.log" 2>&1; then
  pass "own bucket named in the conf: run succeeds"
else
  fail "own bucket named in the conf: run failed: $(cat "$WORK/s3-right/out.log")"
fi

# --- 6. no secret in the output ----------------------------------------------
if grep -rq 'fake-secret-for-tests\|AKIAFAKEFAKEFAKE0000' "$WORK"/s3-*/out.log; then
  fail "the S3 credentials appear in the output"
else
  pass "no S3 credential in the output"
fi

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS test(s) failed" >&2
  exit 1
fi
echo "all consultancy-backup ledger tests passed"
