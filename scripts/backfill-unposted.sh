#!/bin/bash
# Run scripts/backfill-unposted.js on the droplet (sfedits#47) in a throwaway
# container of the deployed bot image. Arguments pass straight through:
#
#   scripts/backfill-unposted.sh                      dry run, Presidio only
#   scripts/backfill-unposted.sh --gemini             dry run, asks Gemini (costs money)
#   scripts/backfill-unposted.sh --commit --limit 10  insert the 10 newest reviewed rows
#   scripts/backfill-unposted.sh --commit --all       insert the rest
#
# Joins the compose network to reach pii-service. Reads only the variables it
# needs from .env and passes them to docker by name, so values stay out of the
# process list. Output lands in data/backfill-unposted/.

set -u

APP_DIR="/root/sfedits"
STRIP_CHARS=$(printf '"\047\r')  # double quote, single quote, carriage return

env_value() {
  grep -m1 "^$1=" "$APP_DIR/.env" 2>/dev/null | cut -d= -f2- | tr -d "$STRIP_CHARS"
}

GEMINI_API_KEY=$(env_value GEMINI_API_KEY)
SUPABASE_URL=$(env_value SUPABASE_URL)
SUPABASE_SECRET_KEY=$(env_value SUPABASE_SECRET_KEY)
IMAGE_TAG=$(env_value IMAGE_TAG)
export GEMINI_API_KEY SUPABASE_URL SUPABASE_SECRET_KEY

if [ -z "$IMAGE_TAG" ]; then
  echo "IMAGE_TAG not set in $APP_DIR/.env" >&2
  exit 1
fi

exec docker run --rm --memory=192m \
  --network sfedits_default \
  -v "$APP_DIR/data:/opt/sfedits/data" \
  -v "$APP_DIR/config.json:/opt/sfedits/config.json:ro" \
  -v "$APP_DIR/watchlist.json:/opt/sfedits/watchlist.json:ro" \
  -e GEMINI_API_KEY -e SUPABASE_URL -e SUPABASE_SECRET_KEY \
  "ghcr.io/mrfinnsmith/sfedits-bot:$IMAGE_TAG" node scripts/backfill-unposted.js "$@"
