# superTodoist

A Super Productivity plugin (`todoist-sync-plugin`) that syncs tasks bidirectionally with Todoist. Two ways to run it:

- **[Standalone](#option-a--standalone-plugin-desktop-or-web)** — install into an SP instance you already run (desktop or web), like any other plugin. Simplest option; sync only happens while that instance is open.
- **[Docker, 24/7](#option-b--run-it-24-7-in-docker)** — runs SP itself inside Docker, driven by a Playwright/Chromium bridge, so sync keeps running with nothing open on your desktop.

Both use the same plugin. Docker just gives you an always-on SP instance with it pre-installed, for when you don't already keep SP running somewhere.

## Contents

- [Layout](#layout)
- [Option A — standalone plugin (desktop or web)](#option-a--standalone-plugin-desktop-or-web)
- [Option B — run it 24/7 in Docker](#option-b--run-it-247-in-docker)
- [What gets sent where](#what-gets-sent-where)
- [Limitations](#limitations)
- [CORS requirements](#cors-requirements)
- [How the sync intervals work](#how-the-sync-intervals-work)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## Prerequisites

- **Option A:** Super Productivity `20.0.0+` (desktop app or a web build) and a Todoist account.
- **Option B:** Docker and the Docker Compose plugin plus a Todoist account. A Nextcloud or other WebDAV server used to sync to your local instance

## Layout

```
todoist-sync-plugin/     the SP plugin itself (manifest.json, plugin.js) - used by both options
bridge/                  Docker-only: Playwright bootstrap that drives headless SP
  Dockerfile
  bootstrap.js           setup + steady-state loop (see below)
  entrypoint.sh          starts Xvfb/x11vnc/noVNC when HEADLESS_DEBUG=true
  healthcheck.sh         container HEALTHCHECK, checks heartbeat file age
docker-compose.yml       Docker-only: sp-web + sp-bridge + autoheal
docker-compose.debug.yml Docker-only override: headed browser + noVNC, for visual debugging
.env.example             Docker-only: copy to .env and fill in
```

## Option A — standalone plugin (desktop or web)

1. In SP, go to **Settings → Plugins**.
2. Under **Install Plugin**, click **Choose Plugin File** and select `todoist-sync-plugin.zip` from this repo (rebuild it first if you've edited `plugin.js`: `cd todoist-sync-plugin && zip -j ../todoist-sync-plugin.zip manifest.json plugin.js`).
3. Find the **Todoist Sync** card in the plugin list and turn its toggle on.
4. Click the gear icon on that card, paste your Todoist API token (Todoist → Settings → Integrations → Developer), optionally adjust the poll interval and uncheck any projects you don't want synced, and click **Save**.

Sync starts immediately (`onReady` checks for a token and begins polling) and continues as long as that SP instance/tab is open. Requires SP `20.0.0+` (see `manifest.json`).

## What gets sent where

The plugin talks only to `api.todoist.com`. It sends task titles, notes, due dates, durations, done state, time spent (as a comment when you complete a task), project, section and tag names, and IDs. Your API token is kept in Super Productivity's local secret storage on that device: it is not synced or exported, and is not encrypted at rest.

## Limitations

- Todoist allows 1,000 requests per 15 minutes. The first sync of an existing Super Productivity list creates Todoist tasks 100 per request, and if Todoist still reports the limit, the plugin pauses syncing for 1 minute, doubling up to 15 minutes, then catches up.
- Recurring tasks are not synced. A linked task that is later made recurring in Todoist keeps syncing its title, notes and labels, but Super Productivity never changes its due date.
- If Todoist reports at least 5 linked open tasks, and more than a fifth of them, as gone in one sync, the plugin assumes its task list is incomplete and leaves them open rather than marking them done (an error in the console says so). Completions that Todoist reports directly are not affected.
- Version 1.2.0 changed how the task ID map is stored and converts the old map on first start. Update every device that has a Todoist token set: a device still on 1.1.0 or older stops syncing (with errors in the console) once another device has converted the map.

## Option B — run it 24/7 in Docker

Runs a full self-hosted SP web build inside Docker, plugin pre-installed and configured, driven headlessly by Playwright — so sync keeps running without a browser tab open anywhere. Configures either of SP's two WebDAV-based sync providers (Nextcloud or generic WebDAV — see `SYNC_PROVIDER` below); either way, your server must send CORS headers (see [CORS requirements](#cors-requirements)).

Setup:

1. `cp .env.example .env` and fill in:
   - `TODOIST_API_TOKEN` — Todoist → Settings → Integrations → Developer
   - `SYNC_PROVIDER` — `nextcloud` (default) or `webdav`, for Super Productivity's own data sync (separate from Todoist). Fill in only the matching block below it:
     - `nextcloud`: `NEXTCLOUD_URL` / `NEXTCLOUD_USER` / `NEXTCLOUD_APP_PASSWORD` / `NEXTCLOUD_SYNC_FOLDER_PATH`. `NEXTCLOUD_URL` is the bare server root (e.g. `https://cloud.example.com`), **not** the `/remote.php/dav/files/...` path — SP builds that itself from the URL + username. The password must be a Nextcloud **app password** (Nextcloud → Settings → Security → App passwords), not your account login password.
     - `webdav`: `WEBDAV_URL` / `WEBDAV_USER` / `WEBDAV_PASSWORD` / `WEBDAV_SYNC_FOLDER_PATH`. Unlike Nextcloud, SP does **not** build the DAV path for you — `WEBDAV_URL` must be the full base URL to sync against (e.g. `https://your-server/remote.php/dav/files/yourUserName/`). SP's own UI marks this provider "experimental and provided as-is, without support"; prefer `nextcloud` when talking to a Nextcloud server.
   - `SYNC_CONFLICT_DEFAULT` — `remote` (default) or `local`: which side wins if Super Productivity's sync-conflict dialog appears with nobody there to click it. Keep `remote`: `local` overwrites your sync server with this container's copy, which on a fresh or reset container is close to empty.
2. Build and start:
   ```
   docker compose up -d --build
   ```

On first boot, `sp-bridge` installs the plugin from the mounted `todoist-sync-plugin.zip`, enables it, sets the Todoist token, and configures sync per `SYNC_PROVIDER`.

To monitor
```
docker compose logs -f sp-bridge
```
Look for `ACT install` / `ACT enable` / `ACT token` / `ACT sync`, then `setup complete` and `entering steady state`. On a later restart these should read `SKIP ...` instead.

## CORS requirements

Applies whenever SP runs as a **browser-based** instance with Nextcloud or WebDAV sync configured — always true for Option B, and true for Option A if your standalone SP is a self-hosted web build rather than the desktop app.

**Why:** SP's Nextcloud and generic-WebDAV providers are both `fetch()` calls from the browser tab to a different origin (your server's domain) — same underlying transport, just different config forms. Browsers block cross-origin requests unless the server sends CORS headers — correct credentials don't matter, and SP can't work around it client-side. Nextcloud has no built-in CORS support for WebDAV (an open upstream feature request, not a `config.php` setting), so a reverse proxy in front of it has to add the headers itself; most other WebDAV servers are the same.

**What the reverse proxy needs to do**, regardless of software:
1. Answer the CORS **preflight** (`OPTIONS`) with `204` and the headers below, without forwarding it to the server — the preflight carries no auth, and Nextcloud/WebDAV requires it.
2. Add the same headers to the real request's response too, not just the preflight.
3. Set `Access-Control-Allow-Origin` to the exact origin SP is loaded from — for Option B that's `http://sp-web` (the Docker Compose service name `sp-bridge`'s browser navigates to internally, unrelated to your public server domain); for Option A, use the web build's real URL.
4. Allow the WebDAV-specific methods and headers below, not just plain HTTP basics.

The four requirements above apply to any reverse proxy — only the directive syntax differs. Configs for the common ones follow; only Nginx Proxy Manager has been verified end-to-end here, so treat the others as a starting point.

#### Nginx Proxy Manager

Paste into the proxy host's `Advanced` tab:

```nginx
more_set_headers 'Access-Control-Allow-Origin: http://sp-web';
more_set_headers 'Access-Control-Allow-Methods: OPTIONS, GET, HEAD, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, LOCK, UNLOCK';
more_set_headers 'Access-Control-Allow-Headers: authorization, depth, content-type, if, destination, overwrite, lock-token, cache-control, pragma, if-match, if-none-match, if-modified-since';
more_set_headers 'Access-Control-Expose-Headers: ETag, Content-Length, Content-Type, Date, Last-Modified';

if ($request_method = OPTIONS) {
    return 204;
}
```

Two nginx-specific gotchas in that snippet:

- **Use `more_set_headers`, not `add_header`.** NPM's default proxy config already sets an `add_header` (`X-Served-By`) inside the proxied location, and nginx discards *all* inherited `add_header`s from the parent block once a location sets its own — silently stripping CORS headers, though the preflight still looks fine since it bypasses that location entirely. `more_set_headers` (from `headers-more`, bundled in OpenResty/NPM) isn't subject to that rule.
- **Uploads failing intermittently.** If GETs/PROPFINDs work but uploads fail with `Request header field <x> is not allowed by Access-Control-Allow-Headers`, it's because SP's service worker adds a header (e.g. `cache-control`) not on your allow-list. The list above covers the ones seen so far; add new ones the same way.

#### Plain Nginx

Same idea, in a `server`/`location` block you control directly — `add_header` is fine here since there's no NPM-injected header in the same location to conflict with:

```nginx
location / {
    add_header Access-Control-Allow-Origin "http://sp-web" always;
    add_header Access-Control-Allow-Methods "OPTIONS, GET, HEAD, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, LOCK, UNLOCK" always;
    add_header Access-Control-Allow-Headers "authorization, depth, content-type, if, destination, overwrite, lock-token, cache-control, pragma, if-match, if-none-match, if-modified-since" always;
    add_header Access-Control-Expose-Headers "ETag, Content-Length, Content-Type, Date, Last-Modified" always;

    if ($request_method = OPTIONS) {
        return 204;
    }

    proxy_pass http://nextcloud;
}
```

The `always` flag matters — without it, `add_header` is dropped from non-2xx/3xx responses, which includes the `401` Nextcloud/WebDAV can return on some paths.

#### Traefik

Traefik's `headers` middleware answers the preflight itself (without forwarding it to the backend) once CORS options are set on it — but only if it runs *before* any auth-related middleware in the chain, since an unauthenticated OPTIONS request would otherwise get rejected there first. Docker-provider labels:

```yaml
labels:
  - "traefik.http.middlewares.nextcloud-cors.headers.accessControlAllowOriginList=http://sp-web"
  - "traefik.http.middlewares.nextcloud-cors.headers.accessControlAllowMethods=OPTIONS,GET,HEAD,DELETE,PROPFIND,PUT,PROPPATCH,COPY,MOVE,REPORT,LOCK,UNLOCK"
  - "traefik.http.middlewares.nextcloud-cors.headers.accessControlAllowHeaders=authorization,depth,content-type,if,destination,overwrite,lock-token,cache-control,pragma,if-match,if-none-match,if-modified-since"
  - "traefik.http.middlewares.nextcloud-cors.headers.accessControlExposeHeaders=ETag,Content-Length,Content-Type,Date,Last-Modified"
  - "traefik.http.middlewares.nextcloud-cors.headers.accessControlMaxAge=86400"
  - "traefik.http.middlewares.nextcloud-cors.headers.addVaryHeader=true"
  - "traefik.http.routers.nextcloud.middlewares=nextcloud-cors"
```

If your router chains other middlewares (auth, rate-limiting), put `nextcloud-cors` first in that comma-separated list.

#### Caddy

```caddyfile
cloud.example.com {
    @cors_preflight {
        method OPTIONS
    }
    handle @cors_preflight {
        header Access-Control-Allow-Origin "http://sp-web"
        header Access-Control-Allow-Methods "OPTIONS, GET, HEAD, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, LOCK, UNLOCK"
        header Access-Control-Allow-Headers "authorization, depth, content-type, if, destination, overwrite, lock-token, cache-control, pragma, if-match, if-none-match, if-modified-since"
        respond 204
    }
    header {
        Access-Control-Allow-Origin "http://sp-web"
        Access-Control-Expose-Headers "ETag, Content-Length, Content-Type, Date, Last-Modified"
    }
    reverse_proxy nextcloud:80
}
```

The `handle @cors_preflight` block short-circuits before `reverse_proxy`, same reasoning as the nginx `if ($request_method = OPTIONS)` branch — the preflight never reaches the backend.

#### Apache (mod_headers + mod_rewrite)

Needs both modules enabled first (`a2enmod headers rewrite`), then inside the `VirtualHost`/`Location` fronting Nextcloud/WebDAV:

```apache
<IfModule mod_headers.c>
    Header always set Access-Control-Allow-Origin "http://sp-web"
    Header always set Access-Control-Allow-Methods "OPTIONS, GET, HEAD, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, LOCK, UNLOCK"
    Header always set Access-Control-Allow-Headers "authorization, depth, content-type, if, destination, overwrite, lock-token, cache-control, pragma, if-match, if-none-match, if-modified-since"
    Header always set Access-Control-Expose-Headers "ETag, Content-Length, Content-Type, Date, Last-Modified"
</IfModule>

RewriteEngine On
RewriteCond %{REQUEST_METHOD} OPTIONS
RewriteRule ^ - [R=204,L]
```

`Header always set` matters here for the same reason as nginx's `always` flag — without it, Apache drops the headers from non-2xx/3xx responses, including the `401`s Nextcloud/WebDAV can return.

Across all of the above: if uploads fail intermittently while GETs/PROPFINDs work, the error is usually `Request header field <x> is not allowed by Access-Control-Allow-Headers` — SP's service worker is adding a header (e.g. `cache-control`) not on your allow-list. The lists above cover the ones seen so far; add new ones the same way on whichever proxy you're using.

### Viewing the container live

By default `sp-bridge` runs headless — logs and rotating screenshots (bind-mounted to `./screenshots`) are the only visibility into it. To watch the browser instead:

```
docker compose down
docker compose -f docker-compose.yml -f docker-compose.debug.yml up -d
```

This switches Chromium to headed mode (via Xvfb) and publishes a noVNC session. Open in a browser:

```
http://<host>:6080/vnc.html?autoconnect=true
```

No password is set on the VNC session — treat that port as trusted-network-only. When you're done, drop back to headless-only:

```
docker compose down
docker compose up -d
```

(Safe to recreate — SP's data lives in the `sp-bridge-profile` volume, not the container.)

### Checking status

```
docker compose ps                                   # STATUS column shows (healthy) once past the ~90s startup grace period
docker compose exec sp-bridge cat /data/heartbeat    # a Unix-ms timestamp; run twice to confirm it's increasing
ls ./screenshots                                     # rotating shot-*.png files, bind-mounted right into the repo
```

Set `SCREENSHOTS_ENABLED=false` in `.env` if you don't need them and want to save the disk space.

To debug task sync:
Add a task in Todoist, wait one poll cycle (2 minutes by default), then:
```
docker compose logs sp-bridge | grep -i todoist-sync
```
Look for a `decision: created SP task` line.

### Resetting local state

SP's entire local dataset (plugin install/config, tasks, sync state) lives in the `sp-bridge-profile` volume, not the image. To force a fresh run of the bootstrap script (re-triggers onboarding, plugin install, token setup, sync setup):

```
docker compose down
docker volume rm supertodoist_sp-bridge-profile
docker compose up -d --build
```

The bridge stops a fresh profile from creating Super Productivity's example task, so the first sync simply downloads your existing data. If a conflict dialog still appears, `SYNC_CONFLICT_DEFAULT` (default `remote`) decides which side wins.

## Sync intervals:

- **SP → Todoist, edited directly in this SP instance**: immediate, event-driven via the plugin's hooks.
- **SP → Todoist, arriving via SP's own Nextcloud/WebDAV sync from another device**: not event-driven — that sync writes directly to SP's data store instead of dispatching the actions the hooks listen for. Caught by a reconciliation pass, run every Todoist poll cycle, that pushes any local task with no Todoist mapping yet.
- **Todoist → SP** (changes made on Todoist's side, new projects/labels, and the reconciliation pass above): polled every 2 minutes by default. Configurable in the plugin's own settings dialog (gear icon on its card, Settings → Plugins) — no env var, since it's stored in SP's plugin settings.
- **SP ↔ Nextcloud/WebDAV** (SP's own data sync, separate from Todoist): pushes local changes promptly; pulls roughly every 60 seconds (observed, not documented).

Moving a task to a different Todoist project or section is picked up the same way as any other Todoist-side change above (next poll cycle) — Todoist doesn't reliably bump a task's `updated_at` on a pure move, so the plugin tracks each task's last-known project/section itself rather than relying on that timestamp.

By default every project (SP's Inbox included) syncs in both directions. To limit sync to specific projects, open the plugin's settings dialog (gear icon on its card, Settings → Plugins) and uncheck the ones to exclude — same dialog as poll interval, so for Option B that means going through the [noVNC debug view](#viewing-the-container-live), since `bootstrap.js` only sets the Todoist token on first boot, not this. A project you exclude still gets name-matched/mirrored as an empty project on the other side (so it shows up here to opt back in later); only its tasks are skipped. A brand-new project is included by default until you've excluded at least one project, after which new projects default to excluded until you check them here.

## Troubleshooting

**Seeing what the plugin is doing.** Only errors are logged by default. Run `localStorage.setItem('todoistSyncDebug', '1')` in DevTools and reload to log every sync decision (the Docker bridge turns this on for you).

**CORS errors (setup fails, or sync uploads fail intermittently).** See [CORS requirements](#cors-requirements) above.

**Sync-conflict dialog appears unexpectedly.** Normal on a fresh profile pointed at a sync folder that already has data — see "Resetting local state" above.

### Docker-specific

**Build hangs on `apt-get install` with no output.** Usually a debconf package (e.g. `tzdata`) prompting interactively with no terminal attached. `bridge/Dockerfile` already sets `DEBIAN_FRONTEND=noninteractive` on its `apt-get` step — keep that prefix if you add packages to that line.

**Edited `plugin.js` but the running container isn't picking it up.** The plugin's code is cached in the browser profile's IndexedDB (`sp-bridge-profile` volume) once installed — `bootstrap.js`'s install check only looks for the plugin ID, not whether its code matches the current zip, so a restart alone won't pick up changes. Rebuild the zip (`cd todoist-sync-plugin && zip -j ../todoist-sync-plugin.zip manifest.json plugin.js`) and upload it over the installed plugin from Settings → Plugins (via the debug/noVNC view; inside the container the file is `/data/todoist-sync-plugin.zip`). The same plugin ID replaces the old code. Don't click **Remove** first: removing a plugin also deletes its saved token, settings and task ID map, which can lead to duplicate tasks on the next sync.

## License

[MIT](LICENSE)
