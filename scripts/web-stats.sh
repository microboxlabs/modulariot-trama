#!/usr/bin/env bash
# Counts the public site's events in Cloud Logging by event, origin, page, platform and blog article.
#   scripts/web-stats.sh <gcp-project> [freshness, default 30d]
# Needs gcloud signed in with logging read access. See src-tauri/crates/trama-server/SHARING.md, Site statistics.
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <gcp-project> [freshness, e.g. 7d]" >&2
  exit 2
fi
project="$1"
freshness="${2:-30d}"

echo "count,event,origin,page,platform,article"
gcloud logging read 'jsonPayload.target="trama_web"' \
  --project "$project" --freshness "$freshness" \
  --format 'csv[no-heading](jsonPayload.fields.web_event,jsonPayload.fields.origin,jsonPayload.fields.page,jsonPayload.fields.platform,jsonPayload.fields.article)' \
  | sort | uniq -c | sort -rn | awk '{ n = $1; $1 = ""; sub(/^ /, ""); print n "," $0 }'
