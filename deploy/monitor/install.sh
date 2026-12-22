#!/usr/bin/env bash
#
# Install or update the VPS monitor (AKK-1117) for the current user (otto_agent).
# Run from a checkout of master:  bash deploy/monitor/install.sh
# Re-running is safe: files are replaced, state (alert file, counters) is kept.
# An existing installations.conf is kept unless INSTALL_CONF=1.
set -euo pipefail

[ "$(id -u)" -ne 0 ] || { echo "Run as otto_agent, not root." >&2; exit 1; }
SRC="$(cd "$(dirname "$0")" && pwd)"
BIN="$HOME/.local/bin"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
CONFDIR="${XDG_CONFIG_HOME:-$HOME/.config}/vps-monitor"

umask 077
mkdir -p "$BIN" "$UNITS" "$CONFDIR"
install -m 700 "$SRC/vps-monitor" "$BIN/vps-monitor"
install -m 700 "$SRC/vps-restore-test" "$BIN/vps-restore-test"
install -m 700 "$SRC/paperclip-stall-check" "$BIN/paperclip-stall-check"
install -m 700 "$SRC/valkey-acl-watch" "$BIN/valkey-acl-watch"
if [ ! -f "$CONFDIR/installations.conf" ] || [ "${INSTALL_CONF:-0}" = 1 ]; then
  install -m 600 "$SRC/installations.conf" "$CONFDIR/installations.conf"
fi
for u in vps-monitor.service vps-monitor.timer vps-restore-test.service vps-restore-test.timer \
  paperclip-stall-check.service paperclip-stall-check.timer \
  valkey-acl-watch.service valkey-acl-watch.timer; do
  install -m 644 "$SRC/$u" "$UNITS/$u"
done
# umask drop-ins (AKK-1227): every user service 0077, dockerd 0022. They apply
# to services (re)started after daemon-reload; dockerd is NOT restarted here
# (that would stop every container), its drop-in takes effect at its next start.
for d in service.d docker.service.d; do
  mkdir -p "$UNITS/$d"
  install -m 600 "$SRC/user-dropins/$d/50-akk1227-umask.conf" "$UNITS/$d/50-akk1227-umask.conf"
done
systemctl --user daemon-reload
systemctl --user enable --now vps-monitor.timer vps-restore-test.timer valkey-acl-watch.timer
# Paperclip stall alarm (AKK-1174): needs a read token, so the timer is only
# enabled once ~/.config/paperclip-stall-check/token exists (see runbook).
PCSC_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/paperclip-stall-check"
mkdir -p "$PCSC_DIR"
chmod 700 "$PCSC_DIR"
# E-mail hook only once Brevo is configured (brevo.conf + brevo-key).
if [ -f "$PCSC_DIR/brevo.conf" ]; then
  install -m 700 "$SRC/paperclip-stall-notify-brevo" "$PCSC_DIR/notify"
fi
if [ -f "$PCSC_DIR/token" ]; then
  systemctl --user enable --now paperclip-stall-check.timer
else
  echo "paperclip-stall-check: no token yet, timer left disabled"
fi
echo "installed; first check:"
systemctl --user start vps-monitor.service
systemctl --user list-timers vps-monitor.timer vps-restore-test.timer valkey-acl-watch.timer --no-pager
