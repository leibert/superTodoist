#!/bin/sh
# Used as the container HEALTHCHECK; the autoheal sidecar restarts this
# container whenever this script exits non-zero.
set -eu

HEARTBEAT_FILE="${HEARTBEAT_FILE:-/data/heartbeat}"
MAX_AGE_SECONDS="${HEARTBEAT_MAX_AGE_SECONDS:-90}"

if [ ! -f "$HEARTBEAT_FILE" ]; then
  echo "no heartbeat file yet at $HEARTBEAT_FILE"
  exit 1
fi

now=$(date +%s)
mtime=$(stat -c %Y "$HEARTBEAT_FILE" 2>/dev/null || stat -f %m "$HEARTBEAT_FILE")
age=$((now - mtime))

if [ "$age" -gt "$MAX_AGE_SECONDS" ]; then
  echo "heartbeat stale: ${age}s old (max ${MAX_AGE_SECONDS}s)"
  exit 1
fi

echo "heartbeat OK: ${age}s old"
exit 0
