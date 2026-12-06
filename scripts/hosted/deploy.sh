#!/usr/bin/env bash
# Put this copy of MuktoOS on a server, or update the one there. Run on your own computer:
#   bash scripts/hosted/deploy.sh root@your-server your.domain [cloudflare]   first time (also sets the server up)
#   bash scripts/hosted/deploy.sh root@your-server                            later: new code only
# Restarting MuktoOS on the server stops an AI chat or a run that is working there, so update when it is quiet.
set -euo pipefail

HOST="${1:?usage: deploy.sh <ssh login> [domain] [cloudflare]}"
DOMAIN="${2:-}"
BEHIND="${3:-}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

ssh "$HOST" 'command -v rsync >/dev/null || { apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q rsync; }; mkdir -p /opt/muktoos'
# Whatever .gitignore keeps out of the repository (settings, keys, logs) stays off the server too.
rsync -az --delete --exclude-from="$ROOT/.gitignore" --exclude .git --exclude test --exclude scripts/mac "$ROOT/" "$HOST:/opt/muktoos/"
if [ -n "$DOMAIN" ]; then ssh "$HOST" "bash /opt/muktoos/scripts/hosted/setup.sh '$DOMAIN' '$BEHIND'"; fi
ssh "$HOST" 'set -e
  chown -R muktoos:muktoos /opt/muktoos
  cd /opt/muktoos && runuser -u muktoos -- npm ci --omit=dev --no-audit --no-fund
  systemctl restart muktoos
  sleep 3
  systemctl is-active muktoos
  code=$(runuser -u muktoos -- cat /home/muktoos/.muktoos/setup-code 2>/dev/null || true)
  if [ -n "$code" ]; then echo "No login yet. Setup code for the first visit: $code"; fi'
