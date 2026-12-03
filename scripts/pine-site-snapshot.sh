#!/bin/bash
# Usage: bash scripts/pine-site-snapshot.sh <paths.json> <snapshot.json> <through>
# Records the site's own API answers for the listed paths (see
# scripts/pine-v6-site-paths.mjs) through the backend handlers built from this
# checkout, against the running local stack's database. It only reads; no
# login is involved. The snapshot feeds scripts/pine-v6-probe.cjs (--site in
# scripts/pine-tv-ingest.mjs).
set -euo pipefail
cd "$(dirname "$0")/.."
paths=$1 out=$2 through=$3
mkdir -p tmp/site-snapshot
cp "$paths" tmp/site-snapshot/paths.json
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go test -c -o tmp/site-snapshot/httpapi.test ./internal/httpapi/
network=$(docker inspect twstock-api-1 -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')
database=$(docker exec twstock-api-1 printenv DATABASE_URL)
MSYS_NO_PATHCONV=1 docker run --rm --network "$network" -v "$(pwd -W 2>/dev/null || pwd)/tmp/site-snapshot:/work" \
  -e PINE_SITE_SNAPSHOT_PATHS=/work/paths.json -e PINE_SITE_SNAPSHOT_OUT=/work/snapshot.json \
  -e PINE_SITE_SNAPSHOT_THROUGH="$through" -e PINE_SITE_SNAPSHOT_DATABASE_URL="$database" -e TZ=Asia/Taipei \
  debian:bookworm-slim /work/httpapi.test -test.run 'TestPineSiteSnapshot$'
cp tmp/site-snapshot/snapshot.json "$out"
