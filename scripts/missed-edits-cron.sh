#!/bin/bash
# Find watched Wikipedia edits the bot never posted and DM a summary (sfedits#44), and add
# the ones that pass PII screening to the edit log as not posted (sfedits#47).
# Runs the check in a throwaway container of the bot image, so the host needs no Node 22.
#
# Reads only the variables it needs from .env (secrets: never echoed, and passed to docker
# by name so the values stay out of the process list). Pings HEALTHCHECKS_PING_URL on
# success; the script itself pings /fail for check problems, and this wrapper pings /fail
# when it cannot run.
#
# Joins the compose network to reach pii-service. A deploy's `down` removes that network
# for a while; the check then runs without it, so alerts still go out, and screening
# waits for a later run.
#
# Install: add to crontab on the droplet
#   */15 * * * * /root/sfedits/scripts/missed-edits-cron.sh >> /var/log/sfedits-missed-edits.log 2>&1

set -u

APP_DIR="/root/sfedits"
LOCK_FILE="/var/lock/sfedits-missed-edits.lock"

# Skip this run if the previous one is still going.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date)] previous run still going, skipping"
  exit 0
fi

# Only the lines we need; the rest of .env is never sourced.
STRIP_CHARS=$(printf '"\047\r')  # double quote, single quote, carriage return
env_value() {
  grep -m1 "^$1=" "$APP_DIR/.env" 2>/dev/null | cut -d= -f2- | tr -d "$STRIP_CHARS"
}
HEALTHCHECKS_PING_URL=$(env_value HEALTHCHECKS_PING_URL)
GEMINI_API_KEY=$(env_value GEMINI_API_KEY)
SUPABASE_URL=$(env_value SUPABASE_URL)
SUPABASE_SECRET_KEY=$(env_value SUPABASE_SECRET_KEY)
export HEALTHCHECKS_PING_URL GEMINI_API_KEY SUPABASE_URL SUPABASE_SECRET_KEY
IMAGE_TAG=$(env_value IMAGE_TAG)

ping_fail() {
  [ -n "$HEALTHCHECKS_PING_URL" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "$1" "${HEALTHCHECKS_PING_URL%/}/fail" >/dev/null 2>&1 \
    || echo "[$(date)] could not ping /fail"
}

# Auto-deploy pins the bot image by SHA via IMAGE_TAG. Before the move to GHCR (no IMAGE_TAG)
# the image was built on the droplet as sfedits_bot:latest. Looks at local images only, so it
# works while the bot container is down.
IMAGE=""
if [ -n "$IMAGE_TAG" ]; then
  IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -Fx "ghcr.io/mrfinnsmith/sfedits-bot:$IMAGE_TAG" | head -1)
fi
if [ -z "$IMAGE" ]; then
  IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^sfedits[_-]bot:latest$' | head -1)
fi
if [ -z "$IMAGE" ]; then
  MSG="missed-edits: bot image not found"
  echo "[$(date)] $MSG"
  ping_fail "$MSG"
  exit 1
fi

NETWORK_ARGS=""
if docker network inspect sfedits_default >/dev/null 2>&1; then
  NETWORK_ARGS="--network sfedits_default"
else
  echo "[$(date)] network sfedits_default not found, running without pii-service"
fi

# 192m, not 96m: an IP editor's country lookup loads the 63MB MaxMind database,
# on top of the DM libraries (~65MB) on runs that send a DM.
# shellcheck disable=SC2086
docker run --rm --memory=192m $NETWORK_ARGS \
  -v "$APP_DIR/data:/opt/sfedits/data" \
  -v "$APP_DIR/config.json:/opt/sfedits/config.json:ro" \
  -v "$APP_DIR/watchlist.json:/opt/sfedits/watchlist.json:ro" \
  -e HEALTHCHECKS_PING_URL -e GEMINI_API_KEY -e SUPABASE_URL -e SUPABASE_SECRET_KEY \
  "$IMAGE" node scripts/missed-edits.js
STATUS=$?

if [ "$STATUS" -ne 0 ]; then
  MSG="missed-edits: docker run exited $STATUS"
  echo "[$(date)] $MSG"
  ping_fail "$MSG"
  exit 1
fi
exit 0
