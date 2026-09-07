#!/bin/sh
set -eu

if [ "${HEADLESS_DEBUG:-false}" = "true" ]; then
  echo "[entrypoint] HEADLESS_DEBUG=true - starting Xvfb + x11vnc + noVNC"
  # This base image doesn't ship x11-common, so /tmp/.X11-unix (where Xvfb
  # creates its socket) doesn't exist by default - without it Xvfb can fail
  # to bind at all, or bind inconsistently across restarts.
  mkdir -p /tmp/.X11-unix
  chmod 1777 /tmp/.X11-unix
  Xvfb :99 -screen 0 1280x800x24 &
  export DISPLAY=:99

  # A fixed sleep here is a race: Xvfb doesn't always finish initializing
  # within a fixed window (especially on a loaded/cold-started host), and
  # Chromium/x11vnc fail hard with "Missing X server or $DISPLAY" if they
  # start before it's ready. Poll for the actual X11 socket instead.
  for i in $(seq 1 50); do
    [ -e /tmp/.X11-unix/X99 ] && break
    sleep 0.2
  done
  if [ ! -e /tmp/.X11-unix/X99 ]; then
    echo "[entrypoint] ERROR: Xvfb did not come up on :99 after 10s" >&2
    exit 1
  fi

  x11vnc -display :99 -forever -shared -rfbport 5900 -nopw -quiet &
  websockify --web=/usr/share/novnc/ 6080 localhost:5900 &
  echo "[entrypoint] noVNC available on :6080 (VNC on :5900)"
fi

exec node /app/bootstrap.js
