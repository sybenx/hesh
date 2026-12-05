#!/usr/bin/env bash
# Builds the full maps the server asked for (contract 0.9.0: resorts made from
# a ski area with "Skiing here?"). Run it from cron on the machine that has
# the server's data folder and Docker, every few minutes:
#
#   */5 * * * * CORDUROY_DATA=/path/to/data /path/to/hesh/pipeline/build-requests.sh >> /tmp/hesh-builds.log 2>&1
#
# For each <data>/map-builds/requests/<id>.json without a result, it runs the
# pipeline into <data>/map-builds/out/<slug>/ and writes <id>.result.json.
# The server imports finished builds within a minute and cleans up. One build
# at a time; a second run while one is going exits at once.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
data="${CORDUROY_DATA:?set CORDUROY_DATA to the server's data folder}"
req="$data/map-builds/requests"
out="$data/map-builds/out"
[[ -d "$req" ]] || exit 0
mkdir -p "$out"

exec 9>"$req/.lock"
flock -n 9 || exit 0

for cfg in "$req"/*.json; do
  [[ -e "$cfg" ]] || continue
  case "$cfg" in *.result.json) continue ;; esac
  id="$(basename "$cfg" .json)"
  result="$req/$id.result.json"
  [[ -e "$result" ]] && continue
  slug="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["slug"])' "$cfg")"
  echo "$(date -u +%FT%TZ) building $slug ($id)"
  if CORDUROY_OUT="$out" "$here/run.sh" build "$cfg" --force; then
    printf '{"ok": true, "slug": "%s"}\n' "$slug" > "$result.tmp"
  else
    printf '{"ok": false, "error": "pipeline failed, see the build log"}\n' > "$result.tmp"
  fi
  mv "$result.tmp" "$result"
done
