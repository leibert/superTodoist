# superTodoist

A Super Productivity plugin (`todoist-sync-plugin`) that syncs tasks, projects and tags two ways with Todoist.

## Contents

- [Prerequisites](#prerequisites)
- [Layout](#layout)
- [Install](#install)
- [What gets sent where](#what-gets-sent-where)
- [Limitations](#limitations)
- [How sync works](#how-sync-works)
- [Troubleshooting](#troubleshooting)
- [Docker deployment (24/7)](#docker-deployment-247)
- [License](#license)

## Prerequisites

Super Productivity `20.0.0+` (desktop app or a web build) and a Todoist account. For the Docker deployment: Docker with the Compose plugin, and a Nextcloud or other WebDAV server for Super Productivity's own sync.

## Layout

```
todoist-sync-plugin/       the plugin itself (manifest.json, plugin.js)
todoist-sync-plugin.zip    the packaged plugin to install
bridge/                    Docker only: Playwright bootstrap that drives headless Super Productivity
docker-compose.yml         Docker only: sp-web + sp-bridge + autoheal
docker-compose.debug.yml   Docker only: headed browser + noVNC, for visual debugging
.env.example               Docker only: copy to .env and fill in
```

## Install

1. In Super Productivity, go to **Settings → Plugins → Community**.
2. Click **Install from file**, select `todoist-sync-plugin.zip` from this repo and confirm. (If you've edited `plugin.js`, rebuild the zip first: `cd todoist-sync-plugin && zip -j ../todoist-sync-plugin.zip manifest.json plugin.js`.)
3. Turn on the **Todoist Sync** toggle.
4. Click its gear icon, paste your Todoist API token (Todoist → Settings → Integrations → Developer), optionally adjust the poll interval and uncheck any projects you don't want synced, and click **Save**.

Sync starts immediately and continues as long as that Super Productivity instance is open.

To upgrade, install the new zip the same way. The same plugin ID replaces the old code and keeps your token, settings and task links. Don't remove the plugin first: removing it deletes all three, which can lead to duplicate tasks on the next sync.

## What gets sent where

The plugin talks only to `api.todoist.com`. It sends task titles, notes, due dates, durations, done state, time spent (as a comment when you complete a task), project, section and tag names, and IDs. Your API token is kept in Super Productivity's local secret storage on that device: it is not synced or exported, and is not encrypted at rest.

## Limitations

- Todoist allows 1,000 requests per 15 minutes. The first sync of an existing Super Productivity list creates Todoist tasks 100 per request, and if Todoist still reports the limit, the plugin pauses syncing for 1 minute, doubling up to 15 minutes, then catches up.
- Recurring tasks are not synced. A linked task that is later made recurring in Todoist keeps syncing its title, notes and labels, but Super Productivity never changes its due date.
- If Todoist reports at least 5 linked open tasks, and more than a fifth of them, as gone in one sync, the plugin assumes its task list is incomplete and leaves them open rather than marking them done (an error in the console says so). Completions that Todoist reports directly are not affected.
- Version 1.2.0 changed how the task ID map is stored and converts the old map on first start. Update every device that has a Todoist token set: a device still on 1.1.0 or older stops syncing (with errors in the console) once another device has converted the map.
- Super Productivity's plugin API has no access to its project sections yet, so Todoist sections are shown as a `[Section name]` prefix on task titles. A title you start with `[...]` in Super Productivity is filed into that Todoist section.

## How sync works

- **Super Productivity → Todoist, edited on this device**: immediately, through the plugin's hooks.
- **Super Productivity → Todoist, arriving through Super Productivity's own sync from another device**: those changes don't fire the hooks, so a reconciliation pass on every poll pushes them.
- **Todoist → Super Productivity**: polled every 2 minutes by default. Change the interval in the plugin's settings (gear icon in Settings → Plugins → Community).

Moving a task to another Todoist project or section is picked up on the next poll. Todoist doesn't reliably update a task's `updated_at` for a pure move, so the plugin tracks each task's last-known project and section itself.

Before creating a task on the other side, the plugin looks for an unlinked task with the same title so it links instead of duplicating: in the same project (or under the same parent) any exact match counts; elsewhere in Todoist only a single match that Todoist created after the Super Productivity task does, and it is then moved to match.

By default every project (Inbox included) syncs both ways. To limit sync, uncheck projects in the plugin's settings. An excluded project is still mirrored as an empty project on the other side, so you can opt back in later; only its tasks are skipped. New projects are included until you've excluded at least one, after which they start excluded until you check them.

## Troubleshooting

**Seeing what the plugin is doing.** Only errors are logged by default. Run `localStorage.setItem('todoistSyncDebug', '1')` in DevTools and reload to log every sync decision.

**Tasks completed in Todoist stay open.** Check the console for the "missing … linked open tasks" message described under [Limitations](#limitations).

## Docker deployment (24/7)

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

Applies whenever SP runs as a **browser-based** instance with Nextcloud or WebDAV sync configured — always true for the Docker deployment, and true for a standalone install if your Super Productivity is a self-hosted web build rather than the desktop app.

**Why:** SP's Nextcloud and generic-WebDAV providers are both `fetch()` calls from the browser tab to a different origin (your server's domain) — same underlying transport, just different config forms. Browsers block cross-origin requests unless the server sends CORS headers — correct credentials don't matter, and SP can't work around it client-side. Nextcloud has no built-in CORS support for WebDAV (an open upstream feature request, not a `config.php` setting), so a reverse proxy in front of it has to add the headers itself; most other WebDAV servers are the same.

**What the reverse proxy needs to do**, regardless of software:
1. Answer the CORS **preflight** (`OPTIONS`) with `204` and the headers below, without forwarding it to the server — the preflight carries no auth, and Nextcloud/WebDAV requires it.
2. Add the same headers to the real request's response too, not just the preflight.
3. Set `Access-Control-Allow-Origin` to the exact origin SP is loaded from — for the Docker deployment that's `http://sp-web` (the Docker Compose service name `sp-bridge`'s browser navigates to internally, unrelated to your public server domain); for a standalone web build, use its real URL.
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

### Docker troubleshooting

**Build hangs on `apt-get install` with no output.** Usually a debconf package (e.g. `tzdata`) prompting interactively with no terminal attached. `bridge/Dockerfile` already sets `DEBIAN_FRONTEND=noninteractive` on its `apt-get` step — keep that prefix if you add packages to that line.

**Edited `plugin.js` but the running container isn't picking it up.** Rebuild the zip (`cd todoist-sync-plugin && zip -j ../todoist-sync-plugin.zip manifest.json plugin.js`) with a new `version` in `manifest.json`, then `docker compose restart sp-bridge`. On start, `bootstrap.js` compares the installed version with the zip's and re-uploads when they differ, which keeps the token, settings and task links. Don't remove the plugin by hand first: removing deletes all three, which can lead to duplicate tasks on the next sync.

## License

[MIT](LICENSE)
