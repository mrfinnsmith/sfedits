#!/bin/bash
# Check that the sfedits bot is running and healthy.
# Sends DMs via Bluesky and Mastodon if anything is wrong.
#
# Checks:
# 1. Bot container is running
# 2. IRC messages received in last 30 minutes
# 3. Successful post in last 2 days
# 4. Auto-deploy ran in the last 3 hours (alerts at most once per 24h)
# 5. main has not sat undeployed for over 24 hours (alerts at most once per 24h)
# 6. auto-deploy has not been stuck mid-deploy for over 20 minutes (alerts at most once per 24h)
#
# Skipped while an auto-deploy is in progress (data/deploy/deploying-since under 20 minutes old):
# the stack is mid down/up. An older stamp means the deploy is stuck: all checks run normally and
# a "stuck" alert is sent (at most once per 24h).
# The "main not deployed" check is off while data/deploy/pinned exists (manual pin).
#
# Install: add to crontab on the droplet
#   */30 * * * * /root/sfedits/scripts/healthcheck.sh >> /var/log/sfedits-healthcheck.log 2>&1

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="/root/sfedits/data"
NOW=$(date +%s)
ALERT=""
DEPLOY_DIR="$DATA_DIR/deploy"

# A deploy is stopping and starting containers. Checking now would raise a false alarm, unless it
# has been going for 20 minutes or more, which means it is stuck.
STUCK_MIN=""
if [ -f "$DEPLOY_DIR/deploying-since" ]; then
  DEPLOYING_SINCE=$(cat "$DEPLOY_DIR/deploying-since" 2>/dev/null)
  case "$DEPLOYING_SINCE" in
    ''|*[!0-9]*) ;;
    *)
      DEPLOYING_AGE=$((NOW - DEPLOYING_SINCE))
      if [ "$DEPLOYING_AGE" -lt 1200 ]; then
        echo "[$(date)] deploy in progress, skipping checks"
        exit 0
      fi
      STUCK_MIN=$((DEPLOYING_AGE / 60))
      ;;
  esac
fi

# Read a heartbeat file, retrying once if a concurrent write left it momentarily
# empty. Echoes the millisecond timestamp, or nothing if the content is invalid.
read_heartbeat() {
  TS=$(cat "$1" 2>/dev/null)
  case "$TS" in
    ''|*[!0-9]*)
      sleep 2
      TS=$(cat "$1" 2>/dev/null)
      ;;
  esac
  case "$TS" in
    ''|*[!0-9]*) echo "" ;;
    *) echo "$TS" ;;
  esac
}

# 1. Check bot container is running
BOT_RUNNING=$(docker ps --format '{{.Names}}' | grep -E 'sfedits.bot')
if [ -z "$BOT_RUNNING" ]; then
  ALERT="bot container is not running"
fi

# 2. Check IRC heartbeat (should update every few seconds)
if [ -z "$ALERT" ] && [ -f "$DATA_DIR/heartbeat-irc" ]; then
  IRC_TS=$(read_heartbeat "$DATA_DIR/heartbeat-irc")
  if [ -z "$IRC_TS" ]; then
    ALERT="heartbeat-irc file is empty or invalid"
  else
    # Convert milliseconds to seconds
    IRC_SECS=$((IRC_TS / 1000))
    IRC_AGE=$((NOW - IRC_SECS))
    if [ "$IRC_AGE" -gt 1800 ]; then
      ALERT="no IRC messages for $((IRC_AGE / 60)) minutes"
    fi
  fi
fi

# 3. Check post heartbeat (at least one post every 2 days)
if [ -z "$ALERT" ] && [ -f "$DATA_DIR/heartbeat-post" ]; then
  POST_TS=$(read_heartbeat "$DATA_DIR/heartbeat-post")
  if [ -z "$POST_TS" ]; then
    ALERT="heartbeat-post file is empty or invalid"
  else
    POST_SECS=$((POST_TS / 1000))
    POST_AGE=$((NOW - POST_SECS))
    TWO_DAYS=172800
    if [ "$POST_AGE" -gt "$TWO_DAYS" ]; then
      ALERT="no successful post for $((POST_AGE / 86400)) days"
    fi
  fi
fi

# Alert about auto-deploy at most once per 24h per kind. Args: kind, message.
deploy_alert() {
  local stamp="$DEPLOY_DIR/alerted-$1" last=0
  [ -f "$stamp" ] && last=$(cat "$stamp" 2>/dev/null)
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  if [ $((NOW - last)) -ge 86400 ]; then
    echo "[$(date)] ALERT: $2"
    node "$SCRIPT_DIR/send-alert.js" "sfedits healthcheck: $2"
    echo "$NOW" > "$stamp"
  fi
}

# 6. A deploy has been running for 20 minutes or more.
if [ -n "$STUCK_MIN" ]; then
  deploy_alert stuck "auto-deploy stuck for $STUCK_MIN minutes"
fi

# 4. Auto-deploy is still running (it writes last-run at the end of every cron run).
if [ -f "$DEPLOY_DIR/last-run" ]; then
  LAST_RUN=$(cat "$DEPLOY_DIR/last-run" 2>/dev/null)
  case "$LAST_RUN" in
    ''|*[!0-9]*) ;;
    *)
      RUN_AGE=$((NOW - LAST_RUN))
      if [ "$RUN_AGE" -gt 10800 ]; then
        deploy_alert last-run "auto-deploy has not run for $((RUN_AGE / 3600)) hours"
      fi
      ;;
  esac
fi

# 5. The deployed commit matches main. Tracks when main was first seen ahead of the deployed SHA.
if [ -f "$DEPLOY_DIR/pinned" ]; then
  # Deliberately pinned to a commit that is not main; restart the clock when unpinned.
  rm -f "$DEPLOY_DIR/undeployed-since"
elif [ -f "$DEPLOY_DIR/deployed-sha" ]; then
  DEPLOYED=$(tr -d '[:space:]' < "$DEPLOY_DIR/deployed-sha")
  MAIN_SHA=$(git -C /root/sfedits rev-parse origin/main 2>/dev/null)
  if [ -z "$MAIN_SHA" ] || [ "$DEPLOYED" = "$MAIN_SHA" ]; then
    rm -f "$DEPLOY_DIR/undeployed-since"
  else
    if [ ! -f "$DEPLOY_DIR/undeployed-since" ]; then
      echo "$NOW" > "$DEPLOY_DIR/undeployed-since"
    fi
    SINCE=$(cat "$DEPLOY_DIR/undeployed-since" 2>/dev/null)
    case "$SINCE" in
      ''|*[!0-9]*) ;;
      *)
        STALE=$((NOW - SINCE))
        if [ "$STALE" -gt 86400 ]; then
          deploy_alert undeployed "main not deployed for $((STALE / 3600)) hours"
        fi
        ;;
    esac
  fi
fi

if [ -n "$ALERT" ]; then
  echo "[$(date)] ALERT: $ALERT"
  node "$SCRIPT_DIR/send-alert.js" "sfedits healthcheck: $ALERT"
  exit 1
else
  echo "[$(date)] OK: $BOT_RUNNING"
  exit 0
fi
