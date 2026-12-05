#!/usr/bin/env bash
# Staging checks for AKK-369 / AKK-382: "/" is the only home page.
#
#   H1  GET /home           -> 308/301, Location: /
#   H2  GET /home?x=1       -> 308/301, Location: /?x=1
#   H3  /sitemap.xml        -> no "/home" entry, "/" listed
#   H4  /, /services, /pricing, /about, /contact, /blog -> 200
#   H5  DB: CMS home content kept (site_pages rows with page_key 'home' >= 1),
#       read-only transaction.
#
# Prints the raw curl/psql output for the evidence and appends one JSON line
# per check to $SMOKE_RESULTS so summary.mjs reports (and fails on) them.
set -uo pipefail

WEB="${SMOKE_WEB_URL:?}"
RESULTS="${SMOKE_RESULTS:?}"

record() { # item name pass(0/1) detail
  local pass=false
  [ "$3" = 1 ] && pass=true
  jq -cn --arg item "$1" --arg name "$2" --argjson pass "$pass" --arg detail "$4" \
    '{item: $item, name: $name, pass: $pass, detail: ($detail | .[0:300])}' >> "$RESULTS"
  echo "$([ "$3" = 1 ] && echo PASS || echo FAIL) [$1] $2 - $4"
}

status_of() { awk 'toupper($1) ~ /^HTTP/ {s=$2} END {print s}' <<<"$1"; }
location_of() { awk 'tolower($1) == "location:" {sub(/\r$/, "", $2); print $2}' <<<"$1"; }

redirect_check() { # item path expected-location
  echo "\$ curl -sI \"$WEB$2\""
  local out status loc
  out="$(curl -sI "$WEB$2")"
  echo "$out"
  status="$(status_of "$out")"
  loc="$(location_of "$out")"
  # Next.js may send an absolute Location; compare the path+query part.
  local rel="${loc#"$WEB"}"
  if { [ "$status" = 308 ] || [ "$status" = 301 ]; } && [ "$rel" = "$3" ]; then
    record "$1" "GET $2 redirects to $3" 1 "HTTP $status Location: $loc"
  else
    record "$1" "GET $2 redirects to $3" 0 "HTTP $status Location: ${loc:-<none>}"
  fi
}

redirect_check H1 "/home" "/"
redirect_check H2 "/home?x=1" "/?x=1"

echo "\$ curl -s \"$WEB/sitemap.xml\""
sitemap="$(curl -s "$WEB/sitemap.xml")"
echo "$sitemap"
home_count="$(grep -c '/home' <<<"$sitemap")"
echo "\$ curl -s \"$WEB/sitemap.xml\" | grep -c '/home'"
echo "$home_count"
if grep -q "<loc>$WEB/\?</loc>" <<<"$sitemap"; then root=1; else root=0; fi
if [ "$home_count" = 0 ] && [ "$root" = 1 ]; then
  record H3 "sitemap has no /home and lists /" 1 "grep -c /home = $home_count, / listed"
else
  record H3 "sitemap has no /home and lists /" 0 "grep -c /home = $home_count, / listed = $root"
fi

for path in / /services /pricing /about /contact /blog; do
  echo "\$ curl -sI \"$WEB$path\""
  out="$(curl -sI "$WEB$path")"
  echo "$out"
  status="$(status_of "$out")"
  if [ "$status" = 200 ]; then
    record H4 "GET $path is 200" 1 "HTTP $status"
  else
    record H4 "GET $path is 200" 0 "HTTP $status"
  fi
done

sql="SELECT page_key, locale, count(*) FROM site_pages WHERE page_key = 'home' GROUP BY page_key, locale ORDER BY locale;"
echo "\$ psql (read-only) -c \"$sql\""
PGPASSWORD=smoke PGOPTIONS="-c default_transaction_read_only=on" \
  psql -h 127.0.0.1 -U smoke -d smoke -c "$sql"
total="$(PGPASSWORD=smoke PGOPTIONS="-c default_transaction_read_only=on" \
  psql -h 127.0.0.1 -U smoke -d smoke -tAc "SELECT count(*) FROM site_pages WHERE page_key = 'home';")"
echo "home rows: ${total:-<error>}"
if [ "${total:-0}" -ge 1 ] 2>/dev/null; then
  record H5 "CMS home content kept in site_pages" 1 "rows with page_key 'home' = $total"
else
  record H5 "CMS home content kept in site_pages" 0 "rows with page_key 'home' = ${total:-<error>}"
fi
exit 0
