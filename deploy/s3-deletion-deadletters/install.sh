#!/usr/bin/env bash
#
# Runs ON THE VPS, by hand, once, after a deploy whose release contains
# dist/jobs/check-s3-deletion-deadletters.js:
#   sudo bash /srv/consultancy-backend/current/deploy/s3-deletion-deadletters/install.sh
#
# Not wired into remote-release.sh: the deploy user cannot write to
# /etc/systemd/system, and installing units stays a reviewed manual step,
# exactly like deploy/backup/install.sh. Later deploys need no re-install: the
# unit runs whatever release 'current' points at.
#
# Runbook: docs/runbooks/s3-deletion-queue.md
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }

SRC="$(cd "$(dirname "$0")" && pwd)"
UNIT_DIR=/etc/systemd/system
CHECK_JS=/srv/consultancy-backend/current/dist/jobs/check-s3-deletion-deadletters.js

if [ ! -f "$CHECK_JS" ]; then
  echo "$CHECK_JS is missing: the live release predates the dead-letter check." >&2
  echo "Deploy a ref that contains it first, then run this again." >&2
  exit 1
fi

for unit in consultancy-s3-deadletter-check.service \
            consultancy-s3-deadletter-check.timer \
            consultancy-s3-deadletter-alert.service; do
  install -m 644 -o root -g root "$SRC/$unit" "$UNIT_DIR/$unit"
done

systemctl daemon-reload
systemctl enable --now consultancy-s3-deadletter-check.timer

# One run now, so a broken install shows up here and not an hour later.
# '|| true': dead letters (exit 3) are a finding, not an install failure.
systemctl start consultancy-s3-deadletter-check.service || true
systemctl status consultancy-s3-deadletter-check.service --no-pager --lines=3 || true
systemctl list-timers consultancy-s3-deadletter-check.timer --no-pager
