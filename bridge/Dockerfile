FROM mcr.microsoft.com/playwright:v1.62.1-jammy

# xvfb/x11vnc/websockify (noVNC) are only started when HEADLESS_DEBUG=true
# (see entrypoint.sh + docker-compose.debug.yml) but are installed
# unconditionally to keep this a single image rather than a debug variant.
RUN DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      xvfb x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bootstrap.js healthcheck.sh entrypoint.sh ./
RUN chmod +x /app/healthcheck.sh /app/entrypoint.sh

ENV NODE_ENV=production
ENTRYPOINT ["/app/entrypoint.sh"]
