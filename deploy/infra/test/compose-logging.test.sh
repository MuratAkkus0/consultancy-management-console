#!/usr/bin/env bash
#
# Every service of deploy/infra/compose.yaml rotates its container log
# (AKK-847): driver json-file, max-size 10m, max-file 3. Without it Docker's
# json-file driver keeps the log forever on the shared disk. The demo stack is
# rendered from the same file (install-demo.sh), so it is covered too.
# No docker needed: a small awk parser for this file's layout.
set -euo pipefail
export LC_ALL=C

FILE="${1:-$(cd "$(dirname "$0")/.." && pwd)/compose.yaml}"
[ -f "$FILE" ] || { echo "compose-logging: $FILE not found" >&2; exit 1; }

# Prints one line per service under "services:": "<name> <driver> <max-size> <max-file>"
# ("-" for a missing value).
report() {
  awk '
    function flush() {
      if (svc != "") print svc, (drv == "" ? "-" : drv), (size == "" ? "-" : size), (files == "" ? "-" : files)
      svc = ""; drv = ""; size = ""; files = ""; inlog = 0; inopt = 0
    }
    /^[^ #]/ { flush(); insvc = ($0 ~ /^services:[[:space:]]*$/); next }
    !insvc { next }
    /^  [a-z0-9_-]+:[[:space:]]*$/ { flush(); svc = $1; sub(/:$/, "", svc); next }
    /^    [a-z_]+:/ { inlog = ($0 ~ /^    logging:[[:space:]]*$/); inopt = 0; next }
    inlog && /^      driver:/ { drv = $2; next }
    inlog && /^      options:[[:space:]]*$/ { inopt = 1; next }
    inlog && inopt && /^        max-size:/ { size = $2; gsub(/"/, "", size); next }
    inlog && inopt && /^        max-file:/ { files = $2; gsub(/"/, "", files); next }
    END { flush() }
  ' "$1"
}

fail=0
check() {
  local file="$1" label="$2" services=0 name drv size files
  while read -r name drv size files; do
    services=$((services + 1))
    if [ "$drv" = json-file ] && [ "$size" = 10m ] && [ "$files" = 3 ]; then
      echo "ok   $label: $name logging json-file 10m x 3"
    else
      echo "FAIL $label: $name logging driver=$drv max-size=$size max-file=$files (want json-file 10m 3)" >&2
      fail=1
    fi
  done < <(report "$file")
  if [ "$services" -lt 2 ]; then
    echo "FAIL $label: found $services services, expected postgres and valkey" >&2
    fail=1
  fi
}

check "$FILE" compose.yaml

# The demo file is the same file through install-demo.sh's sed; render it the
# same way and check again.
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
sed -e "s/^name: consultancy-infra\$/name: demo-infra/" \
  -e "s/container_name: consultancy-/container_name: demo-/" \
  -e "s/--maxmemory 256mb/--maxmemory 64mb/" "$FILE" > "$tmp"
check "$tmp" "demo render"

# Self-test: the parser must notice a missing block.
bad="$(mktemp)"
trap 'rm -f "$tmp" "$bad"' EXIT
awk '/^    logging:/ { skip = 1; next } skip && /^      / { next } { skip = 0; print }' "$FILE" > "$bad"
if report "$bad" | grep -q ' json-file 10m 3$'; then
  echo "FAIL self-test: a file without logging blocks passed" >&2
  fail=1
else
  echo "ok   self-test: a file without logging blocks is rejected"
fi

exit "$fail"
