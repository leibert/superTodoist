#!/bin/sh
set -eu

if [ "${HEADLESS_DEBUG:-false}" = "true" ]; then
  echo "[entrypoint] HEADLESS_DEBUG=true - starting Xvfb + x11vnc + noVNC"
  Xvfb :99 -screen 0 1280x800x24 &
  export DISPLAY=:99
  sleep 1
  x11vnc -display :99 -forever -shared -rfbport 5900 -nopw -quiet &
  websockify --web=/usr/share/novnc/ 6080 localhost:5900 &
  echo "[entrypoint] noVNC available on :6080 (VNC on :5900)"
fi

exec node /app/bootstrap.js
