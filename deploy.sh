#!/bin/bash
# Manual deploy from the Mac. Deploys one commit (default: origin/main) to the droplet by running
# scripts/deploy-droplet.sh there. Nothing is built on the droplet: the script pulls the images CI
# pushed to GHCR for that SHA, switches the stack, verifies the bot, and rolls back on failure.
#
# Usage: ./deploy.sh [<sha-or-ref>]
#
# The deploy script is streamed from the target commit instead of being read from the droplet's
# checkout. That way the first run works even though the droplet checkout predates the script,
# the checkout is never dirtied, and the script that runs is the one that belongs to the commit.
# (It is copied to a temp file first, not run from stdin, so docker and git cannot eat its input.)
#
# Needs DROPLET_IP in .env. The routine cron job on the droplet does the same thing hourly.

set -e

if [ ! -f .env ]; then
  echo "Error: .env file not found"
  echo "Please create .env with DROPLET_IP set"
  exit 1
fi

source .env

if [ -z "$DROPLET_IP" ]; then
  echo "Error: DROPLET_IP not set in .env"
  exit 1
fi

git fetch -q origin
SHA=$(git rev-parse --verify "${1:-origin/main}^{commit}")

if ! git cat-file -e "$SHA:scripts/deploy-droplet.sh" 2>/dev/null; then
  echo "Error: $SHA has no scripts/deploy-droplet.sh"
  exit 1
fi

echo "Deploying $SHA to $DROPLET_IP..."

git show "$SHA:scripts/deploy-droplet.sh" | ssh "root@$DROPLET_IP" \
  'f=$(mktemp) && cat > "$f" && bash "$f" --sha '"$SHA"'; rc=$?; rm -f "$f"; exit $rc'
