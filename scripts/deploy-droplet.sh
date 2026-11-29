#!/bin/bash
# Deploy prebuilt images to the droplet. Runs ON the droplet, never builds anything.
#
# CI builds and tests the bot, admin and pii images once and pushes them to GHCR tagged with the
# full git SHA of main. This script pulls exactly those images and switches the stack to them.
#
# Usage:
#   deploy-droplet.sh               cron mode: deploy origin/main if it is new and its images exist
#   deploy-droplet.sh --sha <sha>   deploy one specific commit (manual deploy or rollback)
#
# A manual deploy of a commit that is not origin/main PINS the droplet: data/deploy/pinned holds
# the SHA and cron runs exit 0 (writing last-run) until a manual deploy of origin/main removes it.
#
# First migration from locally built images is done by hand, not by cron: stop the stack, remove
# the old locally built images, run this script with --sha <origin/main> (it pulls and starts the
# stack), and install the cron line only after data/deploy/deployed-sha exists.
#
# What a run does:
#   1. Takes the deploy lock (/var/lock/sfedits-deploy.lock) and exits quietly if it is held.
#   2. Fetches origin. Cron mode skips the SHA that is already deployed and the SHA that already
#      failed (a failed SHA is never retried; a newer commit on main gets its own try).
#   3. Exits quietly if the three images for the SHA are not in GHCR yet (CI pending or failed).
#      If the registry answers unauthorized/denied (packages may have gone private) it DMs once
#      per SHA instead of staying silent.
#   4. Refuses to start with less than ~2.2GB free on / (DM once per SHA), changing nothing. A
#      full side-by-side pull when the base image changes is ~1.7GB uncompressed plus compressed
#      staging in /var/lib/docker/tmp.
#   5. Pulls the three images by SHA tag. A pull failure changes nothing on the running stack,
#      is NOT recorded as failed-sha (it is usually a network or registry blip), DMs once per
#      SHA, prunes partial layers and exits 1; the next cron run retries.
#   6. Switches: git reset --hard to the SHA (the compose file and watchlist.json are bind
#      mounted from the checkout), sets IMAGE_TAG in .env, docker-compose down, then up --no-build.
#   7. Verifies: all three services running and the bot's IRC heartbeat newer than the switch.
#   8. Success: records deployed-sha, removes the superseded images. Failure after the switch:
#      records failed-sha, rolls back to the previous deployment, removes the target images
#      (they are ~1.7GB) and DMs the owner once.
#
# State lives in /root/sfedits/data/deploy/: deployed-sha, previous-sha, failed-sha, pinned,
# last-run (epoch seconds of the last completed run), deploying-since (epoch seconds, present
# only while a run holds the lock; healthcheck.sh uses it), disk-alerted-sha, pull-alerted-sha,
# ghcr-alerted-sha. Nothing here prints .env.
#
# Install on the droplet (minute 17 avoids the :00/:30 healthcheck and :15/:30/:45 missed-edits runs):
#   17 * * * * /root/sfedits/scripts/deploy-droplet.sh >> /var/log/sfedits-deploy.log 2>&1
#
# The host has bash 5, Node 12, docker-compose 1.29.2. Compose 1.29.2 cannot be trusted to pull
# (it only warns for services that also have build:), so images are pulled with docker directly,
# and `up` always runs with --no-build.
#
# This file is wrapped in main() so bash has read all of it before git reset --hard can replace it.

set -u

REGISTRY="ghcr.io/mrfinnsmith"
SERVICES="bot admin pii"
APP_DIR="${APP_DIR:-/root/sfedits}"
LOCK_FILE="${LOCK_FILE:-/var/lock/sfedits-deploy.lock}"
STATE_DIR="$APP_DIR/data/deploy"
DATA_DIR="$APP_DIR/data"
MIN_FREE_KB="${MIN_FREE_KB:-2306867}"          # 2.2GB
# Verification window, not a timeout on a hanging operation: the bot needs pii-service healthy
# (start_period 30s), then connects to IRC and waits for its first edit before the first heartbeat.
VERIFY_CHECKS="${VERIFY_CHECKS:-24}"
VERIFY_INTERVAL="${VERIFY_INTERVAL:-10}"        # 24 x 10s = 4 minutes

TARGET=""
MANUAL=0
PREV=""            # SHA of the deployment we would roll back to, or empty
LEGACY_HEAD=""     # first deploy only: checkout HEAD before the switch, with the old local images

log() { echo "[$(date)] $*"; }

state_read() { tr -d '[:space:]' < "$STATE_DIR/$1" 2>/dev/null; }

state_write() {
  local tmp="$STATE_DIR/.$1.$$"
  printf '%s\n' "$2" > "$tmp" && mv -f "$tmp" "$STATE_DIR/$1"
}

state_clear() { rm -f "$STATE_DIR/$1"; }

alert() {
  log "ALERT: $1"
  node "$APP_DIR/scripts/send-alert.js" "sfedits deploy: $1" \
    || log "could not deliver alert"
}

image_ref() { echo "$REGISTRY/sfedits-$1:$2"; }

# Returns 0 if all three images exist, 1 if one is simply not there (CI pending or failed), 2 if the
# registry refused us (unauthorized, denied, forbidden: the packages may have gone private).
all_images_exist() {
  local svc out
  for svc in $SERVICES; do
    if ! out=$(docker manifest inspect "$(image_ref "$svc" "$1")" 2>&1); then
      if printf '%s' "$out" | grep -Eqi 'unauthorized|denied|forbidden|authentication required'; then
        return 2
      fi
      return 1
    fi
  done
}

pull_images() {
  local svc
  for svc in $SERVICES; do
    log "pulling $(image_ref "$svc" "$1")"
    docker pull -q "$(image_ref "$svc" "$1")" >/dev/null || return 1
  done
}

images_present() {
  local svc
  for svc in $SERVICES; do
    docker image inspect "$(image_ref "$svc" "$1")" >/dev/null 2>&1 || return 1
  done
}

# Replace only the IMAGE_TAG line in .env (add it if absent, remove it if the value is empty).
# The temp file lives in the same directory as .env so the final mv is an atomic rename on one
# filesystem; owner and mode are copied from the original (GNU coreutils on the droplet).
set_env_tag() {
  local env_file="$APP_DIR/.env" tmp
  tmp=$(mktemp "$APP_DIR/.env.edit.XXXXXX") || return 1
  if awk -v tag="$1" '
    /^IMAGE_TAG=/ { if (!done && tag != "") print "IMAGE_TAG=" tag; done = 1; next }
    { print }
    END { if (!done && tag != "") print "IMAGE_TAG=" tag }
  ' "$env_file" > "$tmp" \
    && chmod --reference="$env_file" "$tmp" \
    && chown --reference="$env_file" "$tmp" \
    && mv -f "$tmp" "$env_file"; then
    return 0
  fi
  rm -f "$tmp"
  return 1
}

free_kb() { df -Pk / | awk 'NR==2 {print $4}'; }

# Down, then up without building. Never a bare `up -d` over existing containers (compose 1.29.2
# crashes with KeyError: 'ContainerConfig' and leaves services down).
restart_stack() {
  cd "$APP_DIR" || return 1
  docker-compose down || log "docker-compose down reported an error, continuing"
  docker-compose up -d --no-build
}

heartbeat_ms() {
  local ts
  ts=$(cat "$DATA_DIR/heartbeat-irc" 2>/dev/null)
  case "$ts" in ''|*[!0-9]*) echo 0 ;; *) echo "$ts" ;; esac
}

# Asks compose for the service's container id, then docker for its state. This is exact (no regex
# that could match sfedits_bot_old or a one-off container) and does not depend on the compose
# project name or the container naming scheme, which differ between compose v1 and v2.
service_running() {
  local id
  id=$(cd "$APP_DIR" && docker-compose ps -q "$1" 2>/dev/null | head -n 1)
  [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null)" = "true" ]
}

# Succeeds once the stack is up and the bot has written an IRC heartbeat after $1 (epoch ms).
verify_stack() {
  local since_ms="$1" i
  for ((i = 1; i <= VERIFY_CHECKS; i++)); do
    if service_running bot && service_running admin \
      && service_running pii-service && [ "$(heartbeat_ms)" -gt "$since_ms" ]; then
      return 0
    fi
    sleep "$VERIFY_INTERVAL"
  done
  return 1
}

now_ms() { echo $(( $(date +%s) * 1000 )); }

# Put the previous deployment back. Echoes nothing; returns 0 only if it came back healthy.
rollback() {
  if [ -z "$PREV" ] && [ -z "$LEGACY_HEAD" ]; then
    log "no previous deployment to roll back to"
    return 1
  fi
  cd "$APP_DIR" || return 1
  if [ -n "$PREV" ]; then
    log "rolling back to $PREV"
    git reset -q --hard "$PREV" || return 1
    set_env_tag "$PREV" || return 1
    images_present "$PREV" || pull_images "$PREV" || return 1
  else
    # First deploy: the old stack ran locally built sfedits_* images, which are only removed
    # after a successful deploy, so they are still here.
    log "rolling back to the locally built images at $LEGACY_HEAD"
    git reset -q --hard "$LEGACY_HEAD" || return 1
    set_env_tag "" || return 1
  fi
  local since
  since=$(now_ms)
  restart_stack || return 1
  verify_stack "$since"
}

# After the switch only (git reset, .env, up, verify). Records the failure, rolls back, DMs once.
fail_deploy() {
  local step="$1" outcome ref svc
  log "deploy of $TARGET failed at: $step"
  state_write failed-sha "$TARGET"
  if [ -z "$PREV" ] && [ -z "$LEGACY_HEAD" ]; then
    outcome="no previous deployment exists, so there was nothing to roll back to"
  elif rollback; then
    outcome="rolled back and the bot is running again"
    # Drop the failed target's images (~1.7GB); refs still in use by a container are refused by
    # docker and ignored.
    for svc in $SERVICES; do
      ref=$(image_ref "$svc" "$TARGET")
      docker rmi "$ref" >/dev/null 2>&1
    done
  else
    outcome="ROLLBACK FAILED, the bot may be down and needs manual attention"
  fi
  alert "deploy of ${TARGET:0:12} failed at step '$step'; $outcome. It will not be retried until a newer commit lands on main."
}

# Remove images the new deployment no longer needs. Never `docker system prune`.
cleanup_images() {
  local svc ref
  docker image prune -f >/dev/null 2>&1
  for svc in $SERVICES; do
    docker images --format '{{.Repository}}:{{.Tag}}' "$REGISTRY/sfedits-$svc" 2>/dev/null \
      | grep -v ":$TARGET\$" | while read -r ref; do docker rmi "$ref" >/dev/null 2>&1; done
  done
  # Old locally built images from before the move to GHCR. Compose will not need them again.
  docker images --format '{{.Repository}}:{{.Tag}}' \
    | grep -E '^sfedits[_-](bot|admin|pii-service|pii):' \
    | while read -r ref; do docker rmi "$ref" >/dev/null 2>&1; done
  docker image prune -f >/dev/null 2>&1
  return 0
}

resolve_target() {
  git fetch -q origin || return 1
  if [ "$MANUAL" -eq 1 ]; then
    TARGET=$(git rev-parse --verify -q "$TARGET^{commit}") || { log "unknown commit $TARGET"; return 2; }
  else
    TARGET=$(git rev-parse origin/main) || return 1
  fi
}

deploy() {
  local deployed
  deployed=$(state_read deployed-sha)
  if [ "$TARGET" = "$deployed" ]; then
    log "$TARGET already deployed"
    return 0
  fi
  if [ "$MANUAL" -eq 0 ] && [ "$TARGET" = "$(state_read failed-sha)" ]; then
    log "$TARGET already failed once, waiting for a newer commit"
    return 0
  fi
  all_images_exist "$TARGET"
  case $? in
    0) ;;
    2)
      log "registry refused access to the images for $TARGET"
      if [ "$(state_read ghcr-alerted-sha)" != "$TARGET" ]; then
        state_write ghcr-alerted-sha "$TARGET"
        alert "GHCR images not readable: packages may be private (registry said unauthorized or denied while checking ${TARGET:0:12}). Nothing was deployed."
      fi
      return 1
      ;;
    *)
      log "images for $TARGET are not in the registry yet (CI pending or failed)"
      return 0
      ;;
  esac

  docker image prune -f >/dev/null 2>&1   # dangling layers only; frees space before the guard
  local free
  free=$(free_kb)
  if [ "${free:-0}" -lt "$MIN_FREE_KB" ]; then
    log "only ${free}KB free on /, need ${MIN_FREE_KB}KB; not deploying $TARGET"
    if [ "$(state_read disk-alerted-sha)" != "$TARGET" ]; then
      state_write disk-alerted-sha "$TARGET"
      alert "not deploying ${TARGET:0:12}: only $((free / 1024))MB free on the droplet (needs $((MIN_FREE_KB / 1024))MB). Free space and it will deploy on the next run."
    fi
    return 1
  fi

  if ! pull_images "$TARGET"; then
    # Not recorded as failed-sha: a pull failure is usually transient, so the next run retries.
    log "pull of $TARGET failed; nothing was changed, will retry on the next run"
    docker image prune -f >/dev/null 2>&1   # drop partial layers from the interrupted pull
    if [ "$(state_read pull-alerted-sha)" != "$TARGET" ]; then
      state_write pull-alerted-sha "$TARGET"
      alert "could not pull the images for ${TARGET:0:12} (network or registry). Nothing was changed and the next run will retry."
    fi
    return 1
  fi

  PREV="$deployed"
  [ -n "$PREV" ] || LEGACY_HEAD=$(git rev-parse HEAD)
  log "deploying $TARGET (previous: ${PREV:-none, first deploy})"
  local since
  since=$(now_ms)
  git reset -q --hard "$TARGET" || { fail_deploy "git reset"; return 1; }
  set_env_tag "$TARGET" || { fail_deploy "set IMAGE_TAG"; return 1; }
  restart_stack || { fail_deploy "docker-compose up"; return 1; }
  verify_stack "$since" || { fail_deploy "verify (bot did not come up and write an IRC heartbeat)"; return 1; }

  [ -z "$PREV" ] || state_write previous-sha "$PREV"
  state_write deployed-sha "$TARGET"
  [ "$(state_read failed-sha)" != "$TARGET" ] || state_clear failed-sha
  cleanup_images
  log "deployed $TARGET"
}

# Pin state follows the last successful manual deploy: not origin/main means pinned.
update_pin() {
  [ "$MANUAL" -eq 1 ] || return 0
  if [ "$TARGET" = "$(git rev-parse origin/main 2>/dev/null)" ]; then
    if [ -f "$STATE_DIR/pinned" ]; then
      state_clear pinned
      log "unpinned: manual deploy of origin/main, cron deploys resume"
    fi
  else
    state_write pinned "$TARGET"
    log "PINNED to $TARGET (not origin/main): cron deploys are paused until a manual deploy of origin/main"
  fi
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --sha) TARGET="${2:-}"; MANUAL=1; shift 2 || break ;;
      *) echo "usage: $0 [--sha <sha>]" >&2; return 2 ;;
    esac
  done
  if [ "$MANUAL" -eq 1 ] && [ -z "$TARGET" ]; then
    echo "usage: $0 [--sha <sha>]" >&2
    return 2
  fi

  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "[$(date)] another deploy is running, skipping"
    return 0
  fi

  mkdir -p "$STATE_DIR" || return 1
  # Tells healthcheck.sh a deploy is in progress (and for how long). Only the lock holder writes
  # and removes it.
  state_write deploying-since "$(date +%s)"
  trap 'rm -f "$STATE_DIR/deploying-since"' EXIT
  rm -f "$STATE_DIR"/.env-edit.*
  cd "$APP_DIR" || return 1

  if [ "$MANUAL" -eq 0 ] && [ -f "$STATE_DIR/pinned" ]; then
    log "pinned to $(state_read pinned); cron deploys are paused (manual deploy of origin/main to resume)"
    state_write last-run "$(date +%s)"
    return 0
  fi

  local rc
  resolve_target
  rc=$?
  if [ "$rc" -ne 0 ]; then
    # Do not record a run: a fetch that keeps failing must show up as a stalled deployer.
    log "could not resolve the commit to deploy (git fetch failed or unknown sha)"
    return 1
  fi

  deploy
  rc=$?
  [ "$rc" -ne 0 ] || update_pin
  state_write last-run "$(date +%s)"
  return $rc
}

main "$@"; exit $?
