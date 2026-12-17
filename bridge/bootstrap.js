'use strict';

/**
 * Headless bootstrap for running the Todoist Sync plugin 24/7 against a
 * self-hosted Super Productivity web build, driven by Playwright/Chromium.
 *
 * All of the selectors below were confirmed by hand against a real running
 * instance of johannesjo/super-productivity:v18.21.1 (see docker-compose.yml)
 * -- not guessed from general SP knowledge. If SP_WEB_IMAGE is bumped to a
 * newer major version, re-verify this file against the real running app
 * before trusting it; Angular Material's auto-generated ids/classes
 * (formly_*, mat-mdc-*) are NOT used here for anything load-bearing, but the
 * component tag names (onboarding-preset-selection, dialog-sync-conflict)
 * and the app's own "e2e-*" test classes could still move between versions.
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const SP_URL = process.env.SP_URL || 'http://sp-web:80/';
const TODOIST_API_TOKEN = process.env.TODOIST_API_TOKEN || '';
// Which of SP's sync providers to configure for its own data sync (separate
// from Todoist). 'nextcloud' (default, back-compat) or 'webdav' (SP's
// generic WebDAV provider - same underlying transport, but a different
// config form and no server-specific URL-building/user-id-discovery).
const SYNC_PROVIDER = (process.env.SYNC_PROVIDER || 'nextcloud').toLowerCase();
// SP's dedicated "Nextcloud" sync provider - NOT generic WebDAV. Its "Server
// URL" is the bare site root (e.g. https://cloud.example.com); SP builds the
// actual /remote.php/dav/files/<user>/ path itself from URL + username. The
// password field is explicitly a Nextcloud "App Password" (Nextcloud ->
// Settings -> Security -> App passwords), not the account login password.
const NEXTCLOUD_URL = process.env.NEXTCLOUD_URL || '';
const NEXTCLOUD_USER = process.env.NEXTCLOUD_USER || '';
const NEXTCLOUD_APP_PASSWORD = process.env.NEXTCLOUD_APP_PASSWORD || '';
// Folder path *within* the Nextcloud account where SP keeps its sync file -
// this is SP's own "Sync Folder Path" field, separate from the server URL
// itself. Left unset, SP defaults it to "super-productivity".
const NEXTCLOUD_SYNC_FOLDER_PATH = process.env.NEXTCLOUD_SYNC_FOLDER_PATH || '';
// Generic WebDAV provider. Unlike Nextcloud, SP does NOT build the DAV path
// for you - WEBDAV_URL must be the full base URL SP should PROPFIND/PUT
// against (e.g. https://your-server/remote.php/dav/files/yourUserName/ for
// a Nextcloud/ownCloud server used via the generic form, or whatever path
// your WebDAV host actually serves). SP's own UI labels this provider
// "experimental and provided as-is, without support" - prefer the Nextcloud
// provider above when talking to Nextcloud.
const WEBDAV_URL = process.env.WEBDAV_URL || '';
const WEBDAV_USER = process.env.WEBDAV_USER || '';
const WEBDAV_PASSWORD = process.env.WEBDAV_PASSWORD || '';
const WEBDAV_SYNC_FOLDER_PATH = process.env.WEBDAV_SYNC_FOLDER_PATH || '';
const PLUGIN_ZIP_PATH = process.env.PLUGIN_ZIP_PATH || '/data/todoist-sync-plugin.zip';
const PROFILE_DIR = process.env.PROFILE_DIR || '/data/chromium-profile';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || '/data/screenshots';
const SCREENSHOTS_ENABLED = process.env.SCREENSHOTS_ENABLED !== 'false';
const HEARTBEAT_FILE = process.env.HEARTBEAT_FILE || '/data/heartbeat';
const HEARTBEAT_INTERVAL_MS = Number(process.env.HEARTBEAT_INTERVAL_SECONDS || 30) * 1000;
const SCREENSHOT_INTERVAL_MS = Number(process.env.SCREENSHOT_INTERVAL_SECONDS || 300) * 1000;
const SCREENSHOT_KEEP = Number(process.env.SCREENSHOT_KEEP || 12);
const CONFLICT_WATCH_INTERVAL_MS = 5000;
// Which side wins when SP's own sync-conflict dialog appears with nobody
// present to click it. This bridge container is the always-on hub, so its
// local state is treated as authoritative by default -- override to
// 'remote' if this instance should defer to other devices instead.
const SYNC_CONFLICT_DEFAULT = (process.env.SYNC_CONFLICT_DEFAULT || 'local').toLowerCase();
const HEADLESS = process.env.HEADLESS_DEBUG !== 'true';

function log(...args) {
  console.log(`[bootstrap] ${new Date().toISOString()}`, ...args);
}

function writeHeartbeat() {
  try {
    fs.mkdirSync(path.dirname(HEARTBEAT_FILE), { recursive: true });
    fs.writeFileSync(HEARTBEAT_FILE, String(Date.now()));
  } catch (e) {
    log('WARN: failed to write heartbeat file', e.message);
  }
}

async function takeScreenshot(page) {
  try {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const file = path.join(SCREENSHOT_DIR, `shot-${Date.now()}.png`);
    await page.screenshot({ path: file });
    const files = fs
      .readdirSync(SCREENSHOT_DIR)
      .filter((f) => f.startsWith('shot-') && f.endsWith('.png'))
      .sort();
    while (files.length > SCREENSHOT_KEEP) {
      fs.unlinkSync(path.join(SCREENSHOT_DIR, files.shift()));
    }
  } catch (e) {
    log('WARN: screenshot failed', e.message);
  }
}

async function dismissOnboardingIfPresent(page) {
  // <onboarding-preset-selection> is the first-run "How do you want to use
  // Super Productivity?" wizard. It only ever shows once per profile; the
  // choice made here doesn't affect sync behavior, so any preset works.
  const preset = page.locator('onboarding-preset-selection .preset-card').first();
  if (await preset.count()) {
    log('onboarding wizard shown - dismissing (first run only)');
    await preset.click();
    await page.waitForTimeout(500);
  }
}

async function gotoSettingsTab(page, tabLabel) {
  await page.goto(`${SP_URL}#/config`, { waitUntil: 'networkidle', timeout: 60000 });
  await page.locator('.mat-mdc-tab .tab-label', { hasText: tabLabel }).click();
  await page.waitForTimeout(600);
}

function pluginCardLocator(page) {
  // Each installed plugin renders as a mat-card with a "<th>ID:</th><td>id</td>"
  // row. Built-in plugins (Todoist Import, GitHub Issues, etc.) render the
  // same way, so matching on the id text is the only reliable way to find
  // *our* plugin instead of one of SP's many bundled ones.
  return page.locator('mat-card', { has: page.locator('td', { hasText: 'todoist-sync' }) });
}

async function ensurePluginInstalledAndEnabled(page) {
  await gotoSettingsTab(page, 'Plugins');

  let card = pluginCardLocator(page);
  if (await card.count()) {
    log('SKIP install: plugin "todoist-sync" already installed');
  } else {
    log('ACT install: uploading plugin zip', PLUGIN_ZIP_PATH);
    await page.locator('input[type="file"][accept=".zip"]').setInputFiles(PLUGIN_ZIP_PATH);
    await page.waitForTimeout(1500);
    card = pluginCardLocator(page);
    if (!(await card.count())) {
      throw new Error('plugin zip was uploaded but no matching plugin card appeared');
    }
  }

  const toggle = card.locator('mat-slide-toggle button[role="switch"]');
  const enabled = (await toggle.getAttribute('aria-checked')) === 'true';
  if (enabled) {
    log('SKIP enable: plugin already enabled');
  } else {
    log('ACT enable: turning on plugin toggle');
    await toggle.click();
    await page.waitForTimeout(1500);
  }

  return card;
}

async function ensureTokenConfigured(page, card) {
  // plugin.js exposes window.__todoistSyncStatus.tokenConfigured itself
  // (added specifically so this check doesn't have to scrape the dialog DOM).
  const status = await page.evaluate(() => window.__todoistSyncStatus);
  if (status && status.tokenConfigured) {
    log('SKIP token: Todoist token already configured');
    return;
  }

  if (!TODOIST_API_TOKEN) {
    throw new Error('Todoist token not configured and TODOIST_API_TOKEN is not set');
  }

  log('ACT token: opening plugin config dialog to set token');
  const gearBtn = card.locator('button', { has: page.locator('mat-icon', { hasText: 'settings' }) });
  await gearBtn.click();
  await page.waitForTimeout(800);
  await page.locator('#todoist-sync-token-input').fill(TODOIST_API_TOKEN);
  await page.locator('mat-dialog-actions button', { hasText: 'Save' }).click();
  await page.waitForTimeout(1200);

  const after = await page.evaluate(() => window.__todoistSyncStatus);
  if (!after || !after.tokenConfigured) {
    throw new Error('saved Todoist token but window.__todoistSyncStatus.tokenConfigured is still false');
  }
  log('token configured successfully');
}

async function resolveSyncConflictIfPresent(page) {
  // <dialog-sync-conflict> is SP's own "Sync: Conflicting Data" dialog
  // (Cancel / Keep remote [file_download icon] / Keep local [file_upload
  // icon]). It can appear on the very first sync (divergent history) or at
  // any later point if this instance and another device raced. Nobody is
  // ever present to click it, so resolve it deterministically.
  const dialog = page.locator('dialog-sync-conflict');
  if (!(await dialog.count())) return false;

  const icon = SYNC_CONFLICT_DEFAULT === 'remote' ? 'file_download' : 'file_upload';
  log(`WARN: sync conflict dialog appeared - auto-resolving as "keep ${SYNC_CONFLICT_DEFAULT}"`);
  try {
    // Short timeout, not Playwright's 30s default: while local ops are
    // actively accumulating, SP can tear down and recreate this dialog
    // every few seconds. A slow click risks racing a stale/detached node
    // against the next poll - fail fast instead and let the next tick
    // (scheduled only after this one finishes, see main()) retry clean.
    await dialog.locator(`button:has(mat-icon:has-text("${icon}"))`).click({ timeout: 3000 });
  } catch (e) {
    log('WARN: conflict dialog click did not land (likely replaced mid-click) - will retry', e.message);
    return false;
  }
  await page.waitForTimeout(500);

  // When SP can't quantify either side's change count (e.g. this device has
  // no record of a previous sync), choosing Keep remote/local above opens a
  // SECOND, separate confirmation dialog (<dialog-confirm>, not another
  // <dialog-sync-conflict>) re-asking "are you sure?" before actually
  // applying it. Confirm it too - it's re-confirming the same choice already
  // made above, not a new decision.
  const confirmDialog = page.locator('dialog-confirm');
  try {
    if (await confirmDialog.count()) {
      log('WARN: follow-up overwrite-confirmation dialog appeared - confirming');
      await confirmDialog.locator('button[e2e="confirmBtn"]').click({ timeout: 3000 });
    }
  } catch (e) {
    log('WARN: overwrite-confirmation click did not land - will retry', e.message);
    return false;
  }
  return true;
}

async function waitForInSyncOrConflict(page, timeoutMs) {
  const result = await Promise.race([
    page
      .waitForFunction(
        () => {
          const btn = document.querySelector('.sync-btn');
          return btn && (btn.getAttribute('aria-label') || '').startsWith('In sync');
        },
        { timeout: timeoutMs },
      )
      .then(() => 'in-sync')
      .catch(() => null),
    page
      .locator('dialog-sync-conflict')
      .waitFor({ state: 'visible', timeout: timeoutMs })
      .then(() => 'conflict')
      .catch(() => null),
  ]);
  return result;
}

async function fillNextcloudForm(page) {
  if (!NEXTCLOUD_URL || !NEXTCLOUD_USER || !NEXTCLOUD_APP_PASSWORD) {
    throw new Error('sync not configured and NEXTCLOUD_URL/NEXTCLOUD_USER/NEXTCLOUD_APP_PASSWORD are not fully set');
  }

  log('ACT sync: configuring Nextcloud sync provider');
  await page.locator('mat-option', { hasText: 'Nextcloud' }).click();
  await page.waitForTimeout(500);

  // This form has no stable e2e-* classes (unlike the generic WebDAV form) -
  // its formly_<n>_input_* element ids aren't stable across sessions either,
  // so match on the real <label> text instead.
  await page.getByLabel('Nextcloud Server URL', { exact: false }).fill(NEXTCLOUD_URL);
  await page.getByLabel('Username', { exact: false }).fill(NEXTCLOUD_USER);
  await page.getByLabel('App Password', { exact: false }).fill(NEXTCLOUD_APP_PASSWORD);
  if (NEXTCLOUD_SYNC_FOLDER_PATH) {
    await page.getByLabel('Sync Folder Path', { exact: false }).fill(NEXTCLOUD_SYNC_FOLDER_PATH);
  }
}

async function fillWebdavForm(page) {
  if (!WEBDAV_URL || !WEBDAV_USER || !WEBDAV_PASSWORD) {
    throw new Error('sync not configured and WEBDAV_URL/WEBDAV_USER/WEBDAV_PASSWORD are not fully set');
  }

  log('ACT sync: configuring generic WebDAV sync provider');
  // mat-option text is "WebDAV (not recommended / no support)" - hasText
  // does a substring match, and no other option's label contains "WebDAV".
  await page.locator('mat-option', { hasText: 'WebDAV' }).click();
  await page.waitForTimeout(500);

  // Unlike the Nextcloud form, generic WebDAV's fields carry stable e2e-*
  // classes (createWebdavFormFields() in SP's sync-form.const.ts) - use
  // those instead of label text.
  await page.locator('.e2e-baseUrl input').fill(WEBDAV_URL);
  await page.locator('.e2e-userName input').fill(WEBDAV_USER);
  await page.locator('.e2e-password input').fill(WEBDAV_PASSWORD);
  if (WEBDAV_SYNC_FOLDER_PATH) {
    await page.locator('.e2e-syncFolderPath input').fill(WEBDAV_SYNC_FOLDER_PATH);
  }
}

async function ensureSyncConfigured(page) {
  await gotoSettingsTab(page, 'Sync & Backup');

  const setupBtn = page.locator('button', { hasText: 'Set up sync' });
  if (!(await setupBtn.count())) {
    log('SKIP sync: sync already configured');
    return;
  }

  await setupBtn.click();
  await page.waitForTimeout(800);

  await page.getByRole('combobox', { name: /Sync provider/i }).click();
  await page.waitForTimeout(500);

  if (SYNC_PROVIDER === 'webdav') {
    await fillWebdavForm(page);
  } else if (SYNC_PROVIDER === 'nextcloud') {
    await fillNextcloudForm(page);
  } else {
    throw new Error(`unknown SYNC_PROVIDER "${SYNC_PROVIDER}" - expected "nextcloud" or "webdav"`);
  }

  await page.locator('button', { hasText: 'Save & Enable Sync' }).click();
  await page.waitForTimeout(1200);

  // "Encrypt before first upload?" prompt - always declined here since no
  // encryption-password env var is wired up (credentials only ever arrive
  // via TODOIST_API_TOKEN/NEXTCLOUD_*/WEBDAV_* as already agreed).
  const skipBtn = page.locator('button', { hasText: 'Skip' });
  if (await skipBtn.count()) {
    await skipBtn.click();
  }

  let result = await waitForInSyncOrConflict(page, 20000);
  if (result === 'conflict') {
    await resolveSyncConflictIfPresent(page);
    result = await waitForInSyncOrConflict(page, 20000);
  }
  if (result !== 'in-sync') {
    throw new Error(`${SYNC_PROVIDER} sync did not reach "In sync" state after initial setup`);
  }
  log(`${SYNC_PROVIDER} sync confirmed in-sync`);
}

async function runSetup(page) {
  await page.goto(SP_URL, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(1500);
  await dismissOnboardingIfPresent(page);

  const card = await ensurePluginInstalledAndEnabled(page);
  await ensureTokenConfigured(page, card);
  await ensureSyncConfigured(page);

  await page.goto(SP_URL, { waitUntil: 'networkidle', timeout: 60000 });
  log('setup complete');
}

function clearStaleChromiumLocks() {
  // A container restart (crash, `docker restart`, autoheal) kills Chromium
  // ungracefully, leaving its singleton-lock files behind in the persistent
  // profile volume. Chromium then refuses to start against that profile,
  // thinking another live process still owns it. Since this container is
  // always the sole owner of PROFILE_DIR, any lock found here at startup is
  // guaranteed stale - safe to clear unconditionally.
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.unlinkSync(path.join(PROFILE_DIR, f));
    } catch (e) {
      // ENOENT is the expected case (no stale lock) - ignore.
    }
  }
}

async function main() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  clearStaleChromiumLocks();
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: HEADLESS,
    args: ['--no-sandbox'],
  });
  // The plugin logs only errors by default; this headless hub wants the full trail.
  await context.addInitScript(() => localStorage.setItem('todoistSyncDebug', '1'));
  const page = context.pages()[0] || (await context.newPage());

  page.on('console', (msg) => log(`[sp:${msg.type()}]`, msg.text()));
  page.on('pageerror', (err) => log('[sp:pageerror]', err.message));

  await runSetup(page);

  writeHeartbeat();
  const heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);
  const screenshotTimer = SCREENSHOTS_ENABLED
    ? setInterval(() => takeScreenshot(page), SCREENSHOT_INTERVAL_MS)
    : null;
  if (!SCREENSHOTS_ENABLED) log('screenshots disabled (SCREENSHOTS_ENABLED=false)');

  // Self-scheduling rather than setInterval: setInterval fires on a fixed
  // clock regardless of whether the previous check finished, so if a click
  // is slow (or the dialog is being rapidly torn down/recreated), multiple
  // overlapping checks end up racing Playwright actions on the same page at
  // once - which is exactly the kind of thing that can land a click on the
  // wrong element while the DOM shifts underneath it. Only queue the next
  // check once the current one has fully resolved.
  let conflictWatchStopped = false;
  let conflictWatchTimer = null;
  async function conflictWatchLoop() {
    if (conflictWatchStopped) return;
    try {
      await resolveSyncConflictIfPresent(page);
    } catch (e) {
      log('WARN: conflict watch failed', e.message);
    }
    if (!conflictWatchStopped) {
      conflictWatchTimer = setTimeout(conflictWatchLoop, CONFLICT_WATCH_INTERVAL_MS);
    }
  }
  conflictWatchTimer = setTimeout(conflictWatchLoop, CONFLICT_WATCH_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    clearInterval(heartbeatTimer);
    clearInterval(screenshotTimer);
    conflictWatchStopped = true;
    clearTimeout(conflictWatchTimer);
    await context.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  log('entering steady state');
  await new Promise(() => {}); // keep the process alive
}

main().catch((e) => {
  console.error('[bootstrap] FATAL', e);
  process.exit(1);
});
