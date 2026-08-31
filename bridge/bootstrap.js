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
const WEBDAV_URL = process.env.WEBDAV_URL || '';
const WEBDAV_USER = process.env.WEBDAV_USER || '';
const WEBDAV_PASSWORD = process.env.WEBDAV_PASSWORD || '';
const PLUGIN_ZIP_PATH = process.env.PLUGIN_ZIP_PATH || '/data/todoist-sync-plugin.zip';
const PROFILE_DIR = process.env.PROFILE_DIR || '/data/chromium-profile';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || '/data/screenshots';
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
  await dialog.locator(`button:has(mat-icon:has-text("${icon}"))`).click();
  await page.waitForTimeout(500);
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

async function ensureWebdavConfigured(page) {
  await gotoSettingsTab(page, 'Sync & Backup');

  const setupBtn = page.locator('button', { hasText: 'Set up sync' });
  if (!(await setupBtn.count())) {
    log('SKIP webdav: sync already configured');
    return;
  }

  if (!WEBDAV_URL || !WEBDAV_USER || !WEBDAV_PASSWORD) {
    throw new Error('sync not configured and WEBDAV_URL/WEBDAV_USER/WEBDAV_PASSWORD are not fully set');
  }

  log('ACT webdav: configuring WebDAV sync provider');
  await setupBtn.click();
  await page.waitForTimeout(800);

  await page.getByRole('combobox', { name: /Sync provider/i }).click();
  await page.waitForTimeout(500);
  // The option label is "WebDAV (not recommended / no support)" per SP's own
  // warning copy - substring match so a copy tweak doesn't break this.
  await page.locator('mat-option', { hasText: 'WebDAV' }).click();
  await page.waitForTimeout(500);

  // These .e2e-* classes are SP's own stable test hooks for this form -
  // preferred over the auto-generated formly_<n>_input_* element ids, which
  // are not stable across reloads/sessions.
  await page.locator('.e2e-baseUrl input').fill(WEBDAV_URL);
  await page.locator('.e2e-userName input').fill(WEBDAV_USER);
  await page.locator('.e2e-password input').fill(WEBDAV_PASSWORD);

  await page.locator('button', { hasText: 'Save & Enable Sync' }).click();
  await page.waitForTimeout(1200);

  // "Encrypt before first upload?" prompt - always declined here since no
  // encryption-password env var is wired up (credentials only ever arrive
  // via TODOIST_API_TOKEN/WEBDAV_* as already agreed).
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
    throw new Error('WebDAV sync did not reach "In sync" state after initial setup');
  }
  log('WebDAV sync confirmed in-sync');
}

async function runSetup(page) {
  await page.goto(SP_URL, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(1500);
  await dismissOnboardingIfPresent(page);

  const card = await ensurePluginInstalledAndEnabled(page);
  await ensureTokenConfigured(page, card);
  await ensureWebdavConfigured(page);

  await page.goto(SP_URL, { waitUntil: 'networkidle', timeout: 60000 });
  log('setup complete');
}

async function main() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: HEADLESS,
    args: ['--no-sandbox'],
  });
  const page = context.pages()[0] || (await context.newPage());

  page.on('console', (msg) => log(`[sp:${msg.type()}]`, msg.text()));
  page.on('pageerror', (err) => log('[sp:pageerror]', err.message));

  await runSetup(page);

  writeHeartbeat();
  const heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);
  const screenshotTimer = setInterval(() => takeScreenshot(page), SCREENSHOT_INTERVAL_MS);
  const conflictTimer = setInterval(() => {
    resolveSyncConflictIfPresent(page).catch((e) => log('WARN: conflict watch failed', e.message));
  }, CONFLICT_WATCH_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    clearInterval(heartbeatTimer);
    clearInterval(screenshotTimer);
    clearInterval(conflictTimer);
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
