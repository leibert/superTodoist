# superTodoist

A Super Productivity plugin (`todoist-sync-plugin`) that bidirectionally syncs tasks with Todoist. There are two ways to use it:

- **[Standalone](#option-a--standalone-plugin-desktop-or-web)** — install it into a Super Productivity you already run (desktop app or a web build), the same as any other SP plugin. Simplest option, but sync only happens while that SP instance is open.
- **[Docker, 24/7](#option-b--run-it-24-7-in-docker)** — a headless deployment that runs SP itself inside Docker, driven by a Playwright/Chromium bridge, so syncing keeps happening even with no desktop open. More moving parts, but it's always on.

Both use the exact same plugin — the Docker option is purely a way to run a full, always-on Super Productivity instance with the plugin already installed and configured, for people who don't already keep SP running somewhere.

## Contents

- [Layout](#layout)
- [Option A — standalone plugin (desktop or web)](#option-a--standalone-plugin-desktop-or-web)
- [Option B — run it 24/7 in Docker](#option-b--run-it-247-in-docker)
- [CORS requirements](#cors-requirements)
- [How the sync intervals work](#how-the-sync-intervals-work)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## Prerequisites

- **Option A:** Super Productivity `14.0.0+` (desktop app or a web build) and a Todoist account.
- **Option B:** Docker and the Docker Compose plugin (`docker compose`, not the standalone `docker-compose`), plus a Todoist account. A Nextcloud server is only required if you want SP's own data (not the Todoist sync) to sync across devices — see step 1 below.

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

If you already run Super Productivity — the desktop app or a web build (self-hosted or `app.super-productivity.com`) — you can install the plugin directly, no Docker involved:

1. In SP, go to **Settings → Plugins**.
2. Under **Install Plugin**, click **Choose Plugin File** and select `todoist-sync-plugin.zip` from this repo (rebuild it first if you've edited `plugin.js`: `cd todoist-sync-plugin && zip -j ../todoist-sync-plugin.zip manifest.json plugin.js`).
3. Find the **Todoist Sync** card in the plugin list and turn its toggle on.
4. Click the gear icon on that card, paste your Todoist API token (Todoist → Settings → Integrations → Developer), optionally adjust the poll interval, and click **Save**.

That's it — sync starts immediately (`onReady` checks for a token and starts polling). It runs for as long as that SP instance/tab stays open; closing it just pauses syncing until you reopen it. Requires SP `14.0.0+` (see `manifest.json`).

This path doesn't touch Nextcloud/WebDAV at all — if you already have your own SP sync set up (or don't use one), that's entirely independent of this plugin.

## Option B — run it 24/7 in Docker

This runs a full self-hosted Super Productivity web build inside Docker with the plugin pre-installed and configured, driven headlessly by Playwright, so it keeps syncing without you keeping a browser tab open anywhere. Setup:

1. `cp .env.example .env` and fill in:
   - `TODOIST_API_TOKEN` — Todoist → Settings → Integrations → Developer
   - `NEXTCLOUD_URL` / `NEXTCLOUD_USER` / `NEXTCLOUD_APP_PASSWORD` / `NEXTCLOUD_SYNC_FOLDER_PATH` — for Super Productivity's own data sync (separate from Todoist). `NEXTCLOUD_URL` is the bare server root (e.g. `https://cloud.example.com`), **not** the `/remote.php/dav/files/...` path — SP builds that itself from the URL + username. The password must be a Nextcloud **app password** (Nextcloud → Settings → Security → App passwords), not your account login password.
   - `SYNC_CONFLICT_DEFAULT` — `local` or `remote`; which side wins if SP's own sync-conflict dialog appears with nobody present to click it (see Troubleshooting below for why this matters on a fresh profile).
2. **Your Nextcloud server must send CORS headers**, or every sync attempt fails exactly as it would in a normal browser tab — see [CORS requirements](#cors-requirements) below.
3. Build and start:
   ```
   docker compose up -d --build
   ```

On first boot, `sp-bridge` installs the plugin from the mounted `todoist-sync-plugin.zip`, enables it, sets the Todoist token, and configures Nextcloud sync — all idempotently, so restarts just verify and skip. Watch it happen:
```
docker compose logs -f sp-bridge
```
Look for `ACT install` / `ACT enable` / `ACT token` / `ACT webdav`, then `setup complete` and `entering steady state`. On a later restart these should read `SKIP ...` instead.

## CORS requirements

This applies whenever SP runs as a **browser-based** instance with Nextcloud sync configured — always true for Option B, and also true for Option A if your "standalone" SP is a self-hosted web build rather than the desktop app. (The desktop app isn't a browser, so it isn't subject to this at all.)

**Why:** SP's Nextcloud sync runs as `fetch()` calls made *from the browser tab SP is running in*, to a *different origin* (your Nextcloud domain). Browsers block cross-origin requests by default unless the target server explicitly says otherwise via CORS response headers — this is true regardless of how correct your username/password/URL are, and it's not something SP itself can work around client-side. Nextcloud has no built-in CORS support for WebDAV (it's an open feature request upstream, not a `config.php` setting), so if Nextcloud sits behind a reverse proxy, the proxy has to add these headers itself.

**What any reverse proxy needs to do**, regardless of software:
1. Answer the CORS **preflight** (an `OPTIONS` request the browser sends before the real one) with `204` and the headers below — without forwarding it to Nextcloud, since Nextcloud requires auth that the preflight never carries.
2. Add the **same headers to the real request's response** too (the actual `GET`/`PUT`/`PROPFIND`/etc.), not just the preflight.
3. Set `Access-Control-Allow-Origin` to the exact origin the browser is actually loading SP from — for Option B that's `http://sp-web` (the Docker Compose service name, since that's literally the URL `sp-bridge`'s browser navigates to internally — nothing to do with your public Nextcloud domain); for a self-hosted web build under Option A, use that build's real URL instead.
4. Allow the WebDAV-specific methods and headers Nextcloud's protocol actually uses (below), not just the plain HTTP basics.

**Concrete example for Nginx Proxy Manager** (paste into the `Advanced` tab's custom-config box for the Nextcloud proxy host):

```nginx
more_set_headers 'Access-Control-Allow-Origin: http://sp-web';
more_set_headers 'Access-Control-Allow-Methods: OPTIONS, GET, HEAD, DELETE, PROPFIND, PUT, PROPPATCH, COPY, MOVE, REPORT, LOCK, UNLOCK';
more_set_headers 'Access-Control-Allow-Headers: authorization, depth, content-type, if, destination, overwrite, lock-token, cache-control, pragma, if-match, if-none-match, if-modified-since';
more_set_headers 'Access-Control-Expose-Headers: ETag, Content-Length, Content-Type, Date, Last-Modified';

if ($request_method = OPTIONS) {
    return 204;
}
```

Two nginx-specific gotchas baked into that snippet, both found the hard way:

- **Use `more_set_headers`, not `add_header`.** NPM's default proxy config already sets one `add_header` (`X-Served-By`) inside the proxied location, and nginx's rule is that a location's own `add_header` discards *all* inherited `add_header`s from the parent `server` block — silently stripping any CORS headers added that way, even though it looks fine on the preflight response (which bypasses that location entirely via the `if` block above). `more_set_headers` (from the `headers-more` module, bundled in OpenResty/NPM by default) isn't subject to that inheritance rule.
- **"Occasional" CORS failures, specifically on uploads.** If GETs/PROPFINDs work fine but sync *uploads* intermittently fail with `Request header field <x> is not allowed by Access-Control-Allow-Headers`, it's because SP's service worker adds a request header (e.g. `cache-control`) that isn't in your allow-list yet — this isn't in SP's own sync code, so it's not obvious from reading it. The list above already covers the ones seen so far; if a new one shows up, add it the same way.

If you're using a different reverse proxy (Apache, Traefik, Caddy), the four requirements above still apply — only the exact directive syntax differs, and that hasn't been verified here since this deployment only uses nginx/NPM.

### Viewing the container live

By default `sp-bridge` runs fully headless — logs and rotating screenshots (bind-mounted to `./screenshots`) are the only window into it. To actually *watch* the browser instead:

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

(Recreating the container this way is safe — SP's own data lives in the `sp-bridge-profile` volume, not in the container, so switching modes doesn't lose anything.)

### Checking status

```
docker compose ps                                   # STATUS column shows (healthy) once past the ~90s startup grace period
docker compose exec sp-bridge cat /data/heartbeat    # a Unix-ms timestamp; run twice to confirm it's increasing
ls ./screenshots                                     # rotating shot-*.png files, bind-mounted right into the repo
```

Set `SCREENSHOTS_ENABLED=false` in `.env` if you don't need them and want to save the disk space.

Real end-to-end check: add a task in Todoist, wait one poll cycle (2 minutes by default), then:
```
docker compose logs sp-bridge | grep -i todoist-sync
```
Look for a `decision: created SP task` line.

### Resetting local state

SP's entire local dataset (plugin install/config, tasks, sync state) lives in the `sp-bridge-profile` Docker volume, not in the container image. To force a genuinely fresh run of the bootstrap script (re-triggers onboarding, plugin install, token setup, Nextcloud setup from scratch):

```
docker compose down
docker volume rm supertodoist_sp-bridge-profile
docker compose up -d --build
```

A brand-new profile seeds a few default demo tasks locally before Nextcloud sync gets configured, so if your Nextcloud folder already has real synced data, expect the sync-conflict dialog to appear once — `SYNC_CONFLICT_DEFAULT` decides which side wins automatically.

## How the sync intervals work

- **SP → Todoist, created/edited directly in this SP instance**: immediate, event-driven via the plugin's hooks.
- **SP → Todoist, arriving via Nextcloud sync from another device**: NOT event-driven — SP's Nextcloud sync applies incoming changes directly to its data store rather than dispatching the same actions the plugin's hooks listen for, so hooks never fire for them. Caught instead by a reconciliation pass that runs every Todoist poll cycle (below) and pushes any local task with no Todoist mapping yet.
- **Todoist → SP** (picking up changes made on Todoist's side, plus new projects/labels, plus the reconciliation pass above): polled every 2 minutes by default. Configurable via the plugin's own "Todoist Sync — Settings" dialog (gear icon on its card under Settings → Plugins → Poll interval) — there's no env var for this, since it's stored in SP's own plugin settings.
- **SP ↔ Nextcloud** (SP's own data sync, separate from Todoist): pushes local changes out promptly; pulls on roughly a 60-second interval (confirmed by observation, not a documented guarantee).

## Troubleshooting

**CORS errors of any kind (setup fails, or sync uploads intermittently fail).** See the dedicated [CORS requirements](#cors-requirements) section above — that's a setup prerequisite, not just a failure mode, so it covers this in full rather than repeating it here.

**Sync-conflict dialog appears unexpectedly.** Normal on a fresh profile pointed at a Nextcloud folder that already has data — see "Resetting local state" above.

### Docker-specific

**`Temporary failure resolving '...'` during `docker compose build`.** A Docker/BuildKit-level DNS problem on the host, not the Dockerfile. Try a full daemon restart (`sudo systemctl restart docker`) and rebuild.

**Build hangs on `apt-get install` with no output.** Usually a debconf package (e.g. `tzdata`) prompting interactively with no terminal attached to answer it. The `bridge/Dockerfile` already sets `DEBIAN_FRONTEND=noninteractive` for its `apt-get` step to avoid this — if you add packages to that `RUN` line later, keep that prefix.

**Edited `plugin.js` but the running container isn't picking it up.** Once installed, the plugin's code is cached inside the browser profile's IndexedDB (in the `sp-bridge-profile` volume) — `bootstrap.js`'s "already installed" check only looks for presence by plugin ID, not whether its code matches the current zip, so a plain restart won't pick up changes. Rebuild the zip (`cd todoist-sync-plugin && zip -j ../todoist-sync-plugin.zip manifest.json plugin.js`), then click **Remove** on the Todoist Sync card in Settings → Plugins (via the debug/noVNC view), then `docker compose restart sp-bridge` so it re-uploads fresh.

## License

[MIT](LICENSE)
