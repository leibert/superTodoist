// Routine logging is off by default so task data stays out of the console.
// To enable it, run localStorage.setItem('todoistSyncDebug', '1') in DevTools
// and reload. Errors are always logged.
const DEBUG =
  typeof localStorage !== 'undefined' && localStorage.getItem('todoistSyncDebug') === '1';
function debugLog(...args) {
  if (DEBUG) console.log(...args);
}

debugLog('[todoist-sync] plugin.js loaded');

// Exposed on window so external tooling (e.g. a headless-deployment bootstrap
// script) can read plugin status via page.evaluate() without scraping the DOM.
window.__todoistSyncStatus = {
  tokenConfigured: false,
  lastPollAt: null,
  lastPollOk: null,
  lastError: null,
};

const TOKEN_SECRET_KEY = 'todoistApiToken';
const TOKEN_INPUT_ID = 'todoist-sync-token-input';
const INTERVAL_INPUT_ID = 'todoist-sync-interval-input';
const PROJECTS_LIST_ID = 'todoist-sync-projects-list';
const PROJECT_CHECKBOX_DATA_ATTR = 'data-todoist-sync-project-id';
const SETTINGS_KEY = 'settings';
const SYNC_STATE_KEY = 'syncState';
const TODOIST_API_BASE = 'https://api.todoist.com/api/v1';
const DEFAULT_POLL_INTERVAL_MS = 2 * 60 * 1000;
const INBOX_PROJECT_ID = 'INBOX_PROJECT';

// ---------------------------------------------------------------------------
// Persistence: ID mapping table, settings, sync_token
// ---------------------------------------------------------------------------

function emptyMap() {
  return {
    tasks: {}, // spTaskId -> { todoistId, updated, deleted? }
    todoistTasks: {}, // todoistId -> spTaskId
    projects: {}, // spProjectId -> { todoistId, updated }
    todoistProjects: {}, // todoistId -> spProjectId
    tags: {}, // spTagId -> { todoistId, todoistName, updated }
    todoistLabels: {}, // lowercased todoist label name -> spTagId
  };
}

// The ID map is stored across several plugin data entries, because SP caps
// each one at 256 KB. Task links are spread over TASK_BUCKETS entries by a
// hash of the SP task id; project, section and tag links share one more.
// The reverse index todoistTasks is rebuilt from the task links on load.
//
// saveMap() writes only the links that changed, merged into what is stored at
// that moment, so two devices changing different tasks don't overwrite each
// other's links. Format 1 kept the whole map in one 'idMap' entry; it is
// migrated on first load.
const LEGACY_MAP_KEY = 'idMap';
const LINKS_KEY = 'links';
const MAP_FORMAT = 2;
const TASK_BUCKETS = 64;
const LINK_COLLECTIONS = ['projects', 'todoistProjects', 'tags', 'todoistLabels'];
const STORED_COLLECTIONS = ['tasks', ...LINK_COLLECTIONS];

function bucketKeyForIndex(i) {
  return `tasks-${String(i).padStart(2, '0')}`;
}

/** FNV-1a hash of the SP task id, so a task always lands in the same entry. */
function taskBucketKey(spTaskId) {
  let h = 0x811c9dc5;
  for (let i = 0; i < spTaskId.length; i++) {
    h ^= spTaskId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return bucketKeyForIndex(h % TASK_BUCKETS);
}

function storageKeyFor(collection, id) {
  return collection === 'tasks' ? taskBucketKey(id) : LINKS_KEY;
}

function parseStored(raw, key) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    console.error('[todoist-sync] ignoring unreadable stored data', key, e);
    return null;
  }
}

function rebuildTodoistTaskIndex(map) {
  map.todoistTasks = {};
  for (const [spTaskId, entry] of Object.entries(map.tasks)) {
    if (entry && entry.todoistId && !entry.deleted) map.todoistTasks[entry.todoistId] = spTaskId;
  }
}

/** Reads every entry; returns each link as a JSON string, keyed by collection and id. */
async function readStoredLinks() {
  const snapshot = {};
  for (const c of STORED_COLLECTIONS) snapshot[c] = {};
  const links = parseStored(await PluginAPI.loadSyncedData(LINKS_KEY), LINKS_KEY) || {};
  for (const c of LINK_COLLECTIONS) {
    for (const [id, entry] of Object.entries(links[c] || {})) snapshot[c][id] = JSON.stringify(entry);
  }
  for (let i = 0; i < TASK_BUCKETS; i++) {
    const key = bucketKeyForIndex(i);
    const bucket = parseStored(await PluginAPI.loadSyncedData(key), key) || {};
    for (const [id, entry] of Object.entries(bucket)) snapshot.tasks[id] = JSON.stringify(entry);
  }
  return snapshot;
}

let _mapCache = null; // the one live map object every caller shares
let _stored = null; // what this device last read or wrote, as in readStoredLinks()
let _mapLoading = null;
// Saves and refreshes run one at a time, so a read-merge-write of an entry
// never interleaves with another one on this device.
let _storageQueue = Promise.resolve();

function enqueueStorage(fn) {
  const run = _storageQueue.then(fn);
  _storageQueue = run.catch(() => undefined);
  return run;
}

async function loadMap() {
  if (_mapCache) return _mapCache;
  if (!_mapLoading) {
    _mapLoading = initMap().finally(() => {
      _mapLoading = null;
    });
  }
  return _mapLoading;
}

async function initMap() {
  const snapshot = await readStoredLinks();
  const map = emptyMap();
  for (const c of STORED_COLLECTIONS) {
    for (const [id, json] of Object.entries(snapshot[c])) map[c][id] = JSON.parse(json);
  }

  const legacy = parseStored(await PluginAPI.loadSyncedData(LEGACY_MAP_KEY), LEGACY_MAP_KEY);
  const needsMigration = !!(legacy && legacy.tasks);
  if (needsMigration) {
    // Links already in the new format win: they are newer than the old map.
    for (const c of STORED_COLLECTIONS) {
      for (const [id, entry] of Object.entries(legacy[c] || {})) {
        if (!(id in map[c])) map[c][id] = entry;
      }
    }
  }
  rebuildTodoistTaskIndex(map);
  _stored = snapshot;
  _mapCache = map;

  if (needsMigration) {
    await saveMap(map);
    // Leaves a marker instead of the old map: a device still on 1.1.0 or
    // older then fails loudly instead of syncing from stale links.
    await PluginAPI.persistDataSynced(
      JSON.stringify({ migratedToFormat: MAP_FORMAT }),
      LEGACY_MAP_KEY,
    );
    debugLog('[todoist-sync] migrated id map to format', MAP_FORMAT);
  }
  return map;
}

function saveMap(map) {
  return enqueueStorage(() => writeChangedLinks(map));
}

async function writeChangedLinks(map) {
  const changesByKey = new Map(); // storage key -> [{ c, id, json }] (json null = removed)
  const note = (c, id, json) => {
    const key = storageKeyFor(c, id);
    if (!changesByKey.has(key)) changesByKey.set(key, []);
    changesByKey.get(key).push({ c, id, json });
  };
  for (const c of STORED_COLLECTIONS) {
    const current = map[c];
    const stored = _stored[c];
    for (const id of Object.keys(current)) {
      const json = JSON.stringify(current[id]);
      if (stored[id] !== json) note(c, id, json);
    }
    for (const id of Object.keys(stored)) {
      if (!(id in current)) note(c, id, null);
    }
  }

  for (const [key, changes] of changesByKey) {
    // Merge into what is stored now, which may hold other devices' changes.
    const entry = parseStored(await PluginAPI.loadSyncedData(key), key) || {};
    for (const { c, id, json } of changes) {
      const target = key === LINKS_KEY ? (entry[c] = entry[c] || {}) : entry;
      if (json === null) delete target[id];
      else target[id] = JSON.parse(json);
    }
    if (key === LINKS_KEY) entry.format = MAP_FORMAT;
    await PluginAPI.persistDataSynced(JSON.stringify(entry), key);
    for (const { c, id, json } of changes) {
      if (json === null) delete _stored[c][id];
      else _stored[c][id] = json;
    }
  }
}

/** Takes in links another device changed, unless this device changed the same
 * link and hasn't saved it yet (that one is written on the next save). */
async function refreshMapFromStorage() {
  if (!_mapCache) return;
  const map = _mapCache;
  const snapshot = await readStoredLinks();
  let changed = 0;
  for (const c of STORED_COLLECTIONS) {
    const ids = new Set([...Object.keys(snapshot[c]), ...Object.keys(_stored[c])]);
    for (const id of ids) {
      const remote = snapshot[c][id];
      const known = _stored[c][id];
      if (remote === known) continue;
      const local = id in map[c] ? JSON.stringify(map[c][id]) : undefined;
      if (local === known) {
        if (remote === undefined) delete map[c][id];
        else map[c][id] = JSON.parse(remote);
        changed++;
      }
      if (remote === undefined) delete _stored[c][id];
      else _stored[c][id] = remote;
    }
  }
  if (changed) {
    rebuildTodoistTaskIndex(map);
    debugLog('[todoist-sync] took in', changed, 'id map changes from another device');
  }
}

// Fires after this plugin's data changes, from this device or through sync.
// Debounced: a sync batch or a burst of local saves becomes one refresh.
let _refreshTimer = null;
PluginAPI.registerHook(PluginAPI.Hooks.PERSISTED_DATA_CHANGED, () => {
  if (!_mapCache) return;
  clearTimeout(_refreshTimer);
  _refreshTimer = setTimeout(() => {
    enqueueStorage(refreshMapFromStorage).catch((e) =>
      console.error('[todoist-sync] failed to refresh id map', e),
    );
  }, 1000);
});

async function loadSettings() {
  const raw = await PluginAPI.loadSyncedData(SETTINGS_KEY);
  return raw ? JSON.parse(raw) : { pollIntervalMs: DEFAULT_POLL_INTERVAL_MS };
}

async function saveSettings(settings) {
  await PluginAPI.persistDataSynced(JSON.stringify(settings), SETTINGS_KEY);
}

/** null/undefined `syncedProjectIds` means "no filter configured" - sync
 * every project, same as before this setting existed. Once the user has
 * unchecked at least one project in the settings dialog, it becomes an
 * explicit allow-list and a brand-new project is excluded by default until
 * they opt it in from that dialog. */
async function isProjectSynced(spProjectId) {
  const settings = await loadSettings();
  if (!settings.syncedProjectIds) return true;
  return settings.syncedProjectIds.includes(spProjectId);
}

async function loadSyncState() {
  const raw = await PluginAPI.loadSyncedData(SYNC_STATE_KEY);
  return raw ? JSON.parse(raw) : { syncToken: '*' };
}

async function saveSyncState(state) {
  await PluginAPI.persistDataSynced(JSON.stringify(state), SYNC_STATE_KEY);
}

// ---------------------------------------------------------------------------
// Todoist HTTP
// ---------------------------------------------------------------------------

// Todoist allows each user 1000 requests per 15 minutes. After a 429 every
// request is refused locally until the pause ends; the pause doubles on each
// consecutive 429 (1 minute up to 15) and resets after a successful poll.
const BACKOFF_MIN_MS = 60 * 1000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;
let _backoffMs = 0;
let _backoffUntil = 0;

function isRateLimited() {
  return Date.now() < _backoffUntil;
}

async function todoistRequest(method, path, body) {
  if (isRateLimited()) {
    throw new Error(
      `Todoist rate limit reached; sync resumes at ${new Date(_backoffUntil).toLocaleTimeString()}.`,
    );
  }
  const token = await PluginAPI.getSecret(TOKEN_SECRET_KEY);
  if (!token) {
    throw new Error(
      'No Todoist API token configured. Open "Todoist Sync: Settings" to add one.',
    );
  }
  const options = { method, headers: { Authorization: `Bearer ${token}` } };
  if (body !== undefined) options.body = body;
  try {
    return await PluginAPI.request(`${TODOIST_API_BASE}${path}`, options);
  } catch (e) {
    if (e && e.status === 429) {
      _backoffMs = Math.min(_backoffMs ? _backoffMs * 2 : BACKOFF_MIN_MS, BACKOFF_MAX_MS);
      _backoffUntil = Date.now() + _backoffMs;
      console.error(
        '[todoist-sync] Todoist rate limit reached; pausing requests for',
        Math.round(_backoffMs / 1000),
        'seconds',
      );
    }
    throw e;
  }
}

/** Todoist's v1 list endpoints (GET /tasks, /projects, /labels, /sections)
 * page results via a `next_cursor` field once an account has enough items -
 * a plain GET silently truncates to the first page (defaults to 50). Every
 * caller here that needs "all my tasks/projects/labels" - especially
 * duplicate-detection, which must see an existing item regardless of which
 * page it's on to avoid recreating it - has to follow the cursor to the end
 * rather than trusting a single page. */
async function todoistRequestAllPages(path) {
  const results = [];
  const sep = path.includes('?') ? '&' : '?';
  const base = `${path}${sep}limit=200`; // the most Todoist returns per page (default 50)
  let cursor = null;
  do {
    const page = await todoistRequest(
      'GET',
      cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base,
    );
    const pageResults = page.results || (Array.isArray(page) ? page : []);
    results.push(...pageResults);
    cursor = page.next_cursor || null;
  } while (cursor);
  return results;
}

// ---------------------------------------------------------------------------
// Field helpers
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function formatDuration(ms) {
  const totalMinutes = Math.round((ms || 0) / 60000);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** SP due fields -> Todoist due fields for a create/update payload. */
function toTodoistDueFields(task, isUpdate) {
  if (task.dueWithTime) return { due_datetime: new Date(task.dueWithTime).toISOString() };
  if (task.dueDay) return { due_date: task.dueDay };
  return isUpdate ? { due_string: 'no date' } : {};
}

/** Todoist `due` object -> SP due fields. API v1 puts both all-day dates and
 * date-times in `date` ("YYYY-MM-DD" vs "YYYY-MM-DDTHH:MM:SS[Z]"). A time
 * without "Z" is the user's local time, which is how `new Date` reads it. */
function fromTodoistDue(due) {
  const value = due && (due.datetime || due.date);
  if (!value) return { dueDay: null, dueWithTime: null };
  if (value.includes('T')) return { dueDay: null, dueWithTime: new Date(value).getTime() };
  return { dueDay: value, dueWithTime: null };
}

/** Titles coming from Todoist must be stored as written: without this, SP reads
 * "#tag", "@date" or "+project" in them as its own short syntax (SP 20+). */
const KEEP_TITLE = { isIgnoreShortSyntax: true };

const DEFAULT_IMPORTED_ESTIMATE_MS = 15 * 60 * 1000;

/** SP timeEstimate (ms) -> Todoist duration fields for a create/update payload. */
function toTodoistDurationFields(task) {
  if (!task.timeEstimate) return {};
  const minutes = Math.round(task.timeEstimate / 60000);
  if (minutes <= 0) return {};
  return { duration: minutes, duration_unit: 'minute' };
}

/** Todoist `duration` object -> SP timeEstimate (ms), or null if unset. */
function todoistDurationToMs(duration) {
  if (!duration || !duration.amount) return null;
  return duration.unit === 'day'
    ? duration.amount * 24 * 60 * 60 * 1000
    : duration.amount * 60000;
}

/** Same as `todoistDurationToMs`, but falls back to a default estimate when a
 * task is first imported from Todoist with no duration set. Only use this for
 * newly-created SP tasks - using it on updates would stomp a locally-set
 * estimate every time Todoist has no duration. */
function todoistDurationToMsForImport(duration) {
  const ms = todoistDurationToMs(duration);
  return ms == null ? DEFAULT_IMPORTED_ESTIMATE_MS : ms;
}

// SuperProductivity has no concept of Todoist "sections" - they're not
// exposed by the plugin API at all (not in getTasks(), getAppState(), or the
// dispatchable-action allowlist). As a workaround, a task titled
// "[Section Name] actual title" is treated as belonging to that section.
const SECTION_PREFIX_RE = /^\[([^\]]+)\]\s*(.*)$/;

/** SP task title -> { sectionName, content }. sectionName is null if no "[..]" prefix. */
function parseSectionPrefix(title) {
  const m = SECTION_PREFIX_RE.exec(title || '');
  if (!m) return { sectionName: null, content: title || '' };
  return { sectionName: m[1].trim(), content: m[2].trim() };
}

/** Todoist section name + task content -> SP task title. */
function withSectionPrefix(sectionName, content) {
  return sectionName ? `[${sectionName}] ${content}` : content;
}

// ---------------------------------------------------------------------------
// Project / label reconciliation (name-match on first link, else create)
// ---------------------------------------------------------------------------

async function ensureTodoistProjectForSpProject(spProjectId) {
  const map = await loadMap();
  const existing = map.projects[spProjectId];
  if (existing && existing.todoistId) return existing.todoistId;

  const remoteList = await todoistRequestAllPages('/projects');

  if (spProjectId === INBOX_PROJECT_ID) {
    const inbox = remoteList.find((p) => p.inbox_project);
    if (inbox) {
      map.projects[spProjectId] = { todoistId: String(inbox.id), updated: Date.now() };
      map.todoistProjects[String(inbox.id)] = spProjectId;
      await saveMap(map);
      debugLog('[todoist-sync] decision: linked SP Inbox to Todoist Inbox project', inbox.id);
      return String(inbox.id);
    }
  }

  const spProjects = await PluginAPI.getAllProjects();
  const spProject = spProjects.find((p) => p.id === spProjectId);
  const title = (spProject && spProject.title) || 'Unnamed Project';

  const match = remoteList.find((p) => p.name.toLowerCase() === title.toLowerCase());
  let todoistId;
  if (match) {
    todoistId = String(match.id);
    debugLog(
      '[todoist-sync] decision: linked existing Todoist project by name match',
      title,
      todoistId,
    );
  } else {
    const created = await todoistRequest('POST', '/projects', { name: title });
    todoistId = String(created.id);
    debugLog('[todoist-sync] decision: created Todoist project', title, todoistId);
  }
  map.projects[spProjectId] = { todoistId, updated: Date.now() };
  map.todoistProjects[todoistId] = spProjectId;
  await saveMap(map);
  return todoistId;
}

async function ensureTodoistLabel(spTagId) {
  const map = await loadMap();
  const existing = map.tags[spTagId];
  if (existing && existing.todoistName) return existing;

  const spTags = await PluginAPI.getAllTags();
  const spTag = spTags.find((t) => t.id === spTagId);
  const title = (spTag && spTag.title) || 'tag';

  const remoteList = await todoistRequestAllPages('/labels');
  const match = remoteList.find((l) => l.name.toLowerCase() === title.toLowerCase());

  let entry;
  if (match) {
    entry = { todoistId: String(match.id), todoistName: match.name, updated: Date.now() };
    debugLog('[todoist-sync] decision: linked existing Todoist label by name match', match.name);
  } else {
    const created = await todoistRequest('POST', '/labels', { name: title });
    entry = { todoistId: String(created.id), todoistName: created.name, updated: Date.now() };
    debugLog('[todoist-sync] decision: created Todoist label', created.name);
  }
  map.tags[spTagId] = entry;
  map.todoistLabels[entry.todoistName.toLowerCase()] = spTagId;
  await saveMap(map);
  return entry;
}

/** Push-side: resolve (or create) the Todoist section for a "[Section] " prefix,
 * scoped to the task's Todoist project. Cached under map.projects[spProjectId].sections. */
async function ensureTodoistSection(spProjectId, todoistProjectId, sectionName) {
  const map = await loadMap();
  const projectEntry = map.projects[spProjectId] || {};
  projectEntry.sections = projectEntry.sections || {};
  const key = sectionName.toLowerCase();
  if (projectEntry.sections[key]) return projectEntry.sections[key].id;

  const remoteList = await todoistRequestAllPages(
    `/sections?project_id=${encodeURIComponent(todoistProjectId)}`,
  );
  const match = remoteList.find((s) => s.name.toLowerCase() === key);

  let section;
  if (match) {
    section = { id: String(match.id), name: match.name };
    debugLog(
      '[todoist-sync] decision: linked existing Todoist section by name match',
      match.name,
      section.id,
    );
  } else {
    const created = await todoistRequest('POST', '/sections', {
      name: sectionName,
      project_id: todoistProjectId,
    });
    section = { id: String(created.id), name: created.name };
    debugLog(
      '[todoist-sync] decision: created Todoist section',
      section.name,
      'in project',
      todoistProjectId,
      section.id,
    );
  }
  projectEntry.sections[key] = section;
  map.projects[spProjectId] = projectEntry;
  await saveMap(map);
  return section.id;
}

/** Pull-side: resolve a Todoist section id back to its name, for building a
 * "[Section] " title prefix. Checks the cache first, falls back to a direct fetch. */
async function resolveTodoistSectionName(sectionId, spProjectId) {
  if (!sectionId) return null;
  const map = await loadMap();
  const projectEntry = map.projects[spProjectId];
  if (projectEntry && projectEntry.sections) {
    const found = Object.values(projectEntry.sections).find((s) => s.id === String(sectionId));
    if (found) return found.name;
  }
  try {
    const section = await todoistRequest('GET', `/sections/${sectionId}`);
    const entry = map.projects[spProjectId] || {};
    entry.sections = entry.sections || {};
    entry.sections[section.name.toLowerCase()] = { id: String(section.id), name: section.name };
    map.projects[spProjectId] = entry;
    await saveMap(map);
    return section.name;
  } catch (e) {
    console.error('[todoist-sync] could not resolve Todoist section', sectionId, e);
    return null;
  }
}

/** Push-side: mirror any brand-new SP project/tag that has no mapping yet. */
async function reconcileNewProjectsAndTags() {
  try {
    const projects = await PluginAPI.getAllProjects();
    const map = await loadMap();
    for (const p of projects) {
      if (p.isArchived || map.projects[p.id]) continue;
      await ensureTodoistProjectForSpProject(p.id);
    }
  } catch (e) {
    console.error('[todoist-sync] failed to reconcile new projects', e);
  }
  try {
    const tags = await PluginAPI.getAllTags();
    const map = await loadMap();
    for (const t of tags) {
      if (t.id === 'TODAY' || map.tags[t.id]) continue; // TODAY is SP's virtual tag
      await ensureTodoistLabel(t.id);
    }
  } catch (e) {
    console.error('[todoist-sync] failed to reconcile new tags', e);
  }
}

/** Closes a Todoist task and marks it as such in the map, so repeated
 * reconciliation passes don't keep re-closing an already-closed task. Best
 * effort: `doneSynced` can get wiped if `pushTaskToTodoist` later rewrites
 * this same map entry wholesale (e.g. a subsequent content edit) - that just
 * costs one redundant (harmless) close call on the next pass, not a bug. */
async function closeReconciledDoneTask(todoistId, spTaskId) {
  const queued = canQueue() && _batch.creates.get(todoistId);
  if (queued) {
    // Created in this batch: close it in the same request.
    queued.closeUuid = makeUuid();
    _batch.commands.push({ type: 'item_close', uuid: queued.closeUuid, args: { id: todoistId } });
    return;
  }
  try {
    await todoistRequest('POST', `/tasks/${todoistId}/close`, undefined);
    debugLog(
      '[todoist-sync] decision: closed Todoist task',
      todoistId,
      '- reason: reconciled local task was already marked done',
    );
    const map = await loadMap();
    if (map.tasks[spTaskId]) {
      map.tasks[spTaskId] = { ...map.tasks[spTaskId], doneSynced: true };
      await saveMap(map);
    }
  } catch (e) {
    console.error('[todoist-sync] failed to close reconciled done task on Todoist', spTaskId, e);
  }
}

/** Un-completing a task in SP has to reopen it on Todoist, or the next poll
 * sees it missing from Todoist's active tasks and marks it done again. */
async function reopenTodoistTask(todoistId, spTaskId) {
  try {
    await todoistRequest('POST', `/tasks/${todoistId}/reopen`, undefined);
    debugLog('[todoist-sync] decision: reopened Todoist task', todoistId);
    const map = await loadMap();
    if (map.tasks[spTaskId]) {
      map.tasks[spTaskId] = { ...map.tasks[spTaskId], doneSynced: false };
      await saveMap(map);
    }
  } catch (e) {
    console.error('[todoist-sync] failed to reopen Todoist task', spTaskId, e);
  }
}

// ---------------------------------------------------------------------------
// Batching for the reconciliation pass
// ---------------------------------------------------------------------------

// During reconcileUnmappedTasks, new Todoist tasks are queued as Sync API
// commands and sent 100 per request (Todoist's maximum) instead of one REST
// call each, and the duplicate check reads one shared copy of Todoist's
// active tasks instead of fetching it per task. A first sync of 500 tasks
// drops from about 1,500 requests to a handful.
const SYNC_COMMANDS_PER_REQUEST = 100;
let _batch = null;

function newBatch() {
  return {
    commands: [],
    creates: new Map(), // temp id -> { spTaskId, mapEntry, queuedAt, closeUuid? }
    pendingBySpTask: new Map(), // spTaskId -> temp id, until its mapping is saved
    activeTasks: null, // Promise of Todoist's active tasks, fetched on first use
    isFlushing: false,
  };
}

function canQueue() {
  return !!(_batch && !_batch.isFlushing);
}

/** Sync API command ids: any unique string. crypto.randomUUID is missing on
 * plain-http pages such as the Docker web build. */
function makeUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** REST create fields -> Sync API item_add args (due and duration are objects there). */
function toSyncItemArgs(fields) {
  const { due_date, due_datetime, due_string, duration, duration_unit, ...args } = fields;
  if (due_datetime) args.due = { date: due_datetime.replace(/\.\d{3}Z$/, 'Z') };
  else if (due_date) args.due = { date: due_date };
  if (duration) args.duration = { amount: duration, unit: duration_unit };
  return args;
}

function queueTaskCreate(spTaskId, fields, mapEntry) {
  const tempId = makeUuid();
  _batch.commands.push({
    type: 'item_add',
    uuid: makeUuid(),
    temp_id: tempId,
    args: toSyncItemArgs(fields),
  });
  // `updated` is the queue time, so a local edit made while the batch is in
  // flight is still newer and gets pushed on the next pass.
  _batch.creates.set(tempId, { spTaskId, mapEntry, queuedAt: Date.now() });
  _batch.pendingBySpTask.set(spTaskId, tempId);
  return tempId;
}

/** Shared copy of Todoist's active tasks for the duplicate check, during a pass. */
async function listActiveTodoistTasks({ projectId, parentId }) {
  if (_batch) {
    if (!_batch.activeTasks) _batch.activeTasks = todoistRequestAllPages('/tasks');
    const all = await _batch.activeTasks;
    if (parentId) return all.filter((t) => String(t.parent_id) === String(parentId));
    if (projectId) return all.filter((t) => String(t.project_id) === String(projectId));
    return all;
  }
  if (parentId) return todoistRequestAllPages(`/tasks?parent_id=${encodeURIComponent(parentId)}`);
  if (projectId) return todoistRequestAllPages(`/tasks?project_id=${encodeURIComponent(projectId)}`);
  return todoistRequestAllPages('/tasks');
}

/** Sends the queued commands and saves the links of every task Todoist created.
 * Anything not created (a failed request or a rejected command) stays
 * unmapped and is retried on the next pass; if a request succeeded but its
 * response was lost, the duplicate check adopts those tasks then. */
async function flushBatch(batch) {
  batch.isFlushing = true;
  const realIds = {};
  const okUuids = new Set();
  const resolve = (v) => (typeof v === 'string' && realIds[v]) || v;
  try {
    for (let i = 0; i < batch.commands.length; i += SYNC_COMMANDS_PER_REQUEST) {
      // A temp id from an earlier request is replaced by its real id.
      const chunk = batch.commands.slice(i, i + SYNC_COMMANDS_PER_REQUEST).map((c) => ({
        ...c,
        args: {
          ...c.args,
          ...(c.args.id ? { id: resolve(c.args.id) } : {}),
          ...(c.args.parent_id ? { parent_id: resolve(c.args.parent_id) } : {}),
        },
      }));
      const res = await todoistRequest('POST', '/sync', { commands: chunk });
      Object.assign(realIds, res.temp_id_mapping || {});
      for (const c of chunk) {
        const status = res.sync_status && res.sync_status[c.uuid];
        if (status === 'ok') okUuids.add(c.uuid);
        else console.error('[todoist-sync] Todoist rejected', c.type, JSON.stringify(status));
      }
    }
  } catch (e) {
    console.error('[todoist-sync] batch request failed; the rest is retried next poll', e);
  } finally {
    const map = await loadMap();
    let created = 0;
    for (const [tempId, c] of batch.creates) {
      const id = realIds[tempId];
      if (!id) continue;
      map.tasks[c.spTaskId] = {
        ...c.mapEntry,
        todoistId: String(id),
        updated: c.queuedAt,
        ...(c.closeUuid && okUuids.has(c.closeUuid) ? { doneSynced: true } : {}),
      };
      map.todoistTasks[String(id)] = c.spTaskId;
      created++;
    }
    if (created) await saveMap(map);
    debugLog('[todoist-sync] batch: created', created, 'of', batch.creates.size, 'Todoist tasks');
  }
}

/** Push-side: catches local task changes that never went through the
 * taskCreated/taskUpdate/taskComplete hooks - notably anything that arrives
 * through SP's own Nextcloud/WebDAV sync from another device. SP's sync
 * engine applies incoming remote operations directly to the data store
 * rather than dispatching the same actions the hooks listen for, so hooks
 * never fire for them. Covers two cases: a task with no Todoist mapping yet
 * (never pushed at all), and an already-mapped task whose local state (edits,
 * or being marked done) moved on since the last time it was pushed. */
async function reconcileUnmappedTasks() {
  const batch = newBatch();
  _batch = batch;
  try {
    await reconcileUnmappedTasksInBatch();
  } finally {
    try {
      if (batch.commands.length) await flushBatch(batch);
    } finally {
      _batch = null;
    }
  }
}

async function reconcileUnmappedTasksInBatch() {
  try {
    const map = await loadMap();
    const tasks = await PluginAPI.getTasks();
    for (const task of tasks) {
      if (task.repeatCfgId) continue; // recurring tasks are out of scope, same as pushTaskToTodoist
      const existing = map.tasks[task.id];

      // Deleted on Todoist and marked done here: don't recreate it there.
      if (existing && existing.deleted && task.isDone) continue;

      if (!existing || !existing.todoistId || existing.deleted) {
        const todoistId = await pushTaskToTodoist(
          task,
          'reconciliation: found local task with no Todoist mapping',
        );
        if (todoistId && task.isDone) {
          await closeReconciledDoneTask(todoistId, task.id);
        }
        continue;
      }

      // Un-completed on another device, so no hook fired here.
      if (!task.isDone && existing.doneSynced) {
        // Re-read: it may have been completed again while this loop was running.
        const fresh = (await PluginAPI.getTasks()).find((t) => t.id === task.id);
        if (fresh && !fresh.isDone) await reopenTodoistTask(existing.todoistId, task.id);
      }

      // Already mapped - check for local changes since the last push that no
      // hook caught (e.g. a content edit applied via Nextcloud sync).
      const localUpdated = task.updated || task.created || 0;
      if (localUpdated > (existing.updated || 0)) {
        await pushTaskToTodoist(
          task,
          'reconciliation: local task changed since last push (hook did not fire for it)',
        );
      }

      // Independent of content drift: catch "marked done elsewhere" the same
      // way, since that also never fires taskComplete when applied via sync.
      if (task.isDone && !existing.doneSynced) {
        await closeReconciledDoneTask(existing.todoistId, task.id);
      }
    }
  } catch (e) {
    console.error('[todoist-sync] failed to reconcile unmapped tasks', e);
  }
}

/** Pull-side counterpart to the closeReconciledDoneTask catch-up above: a
 * completion that happened on Todoist's side never resurfaces on its own if
 * the incremental delta that reported it was missed (e.g. this instance was
 * offline, errored on that poll, or its sync_token got reset to a full sync -
 * a full sync only returns currently-active items, so an already-completed
 * task is simply absent from it rather than reported as checked). Todoist
 * only announces a checked:true transition once, at the moment it happens;
 * there's no way to ask it to resend that event later. So instead this
 * cross-checks every locally-open, already-mapped task against Todoist's
 * current active-task list on every poll: if Todoist no longer considers it
 * active (completed or deleted there) and SP is still showing it open, close
 * it locally - same "mark done rather than guess/delete" rule already used
 * for is_deleted in applyRemoteTaskChange. */
// If Todoist suddenly reports many linked tasks as gone at once, its task list
// is far more likely incomplete than all of them finished: skip instead of
// completing them in bulk. Completions reported by the sync update itself are
// applied before this and are not affected.
const MISSING_TASKS_SAFETY_MIN = 5;
const MISSING_TASKS_SAFETY_RATIO = 0.2;

async function reconcileMissedCompletions() {
  try {
    const map = await loadMap();
    const mappedEntries = Object.entries(map.tasks).filter(
      ([, entry]) => entry.todoistId && !entry.deleted,
    );
    if (!mappedEntries.length) return;

    const activeTasks = await todoistRequestAllPages('/tasks');
    const activeIds = new Set(activeTasks.map((t) => String(t.id)));

    const spTasks = await PluginAPI.getTasks();
    const spTasksById = new Map(spTasks.map((t) => [t.id, t]));

    const open = mappedEntries.filter(([spTaskId]) => {
      const spTask = spTasksById.get(spTaskId);
      return spTask && !spTask.isDone;
    });
    const missing = open.filter(([, entry]) => !activeIds.has(entry.todoistId));
    if (
      missing.length >= MISSING_TASKS_SAFETY_MIN &&
      missing.length > open.length * MISSING_TASKS_SAFETY_RATIO
    ) {
      const msg = `Todoist's task list is missing ${missing.length} of ${open.length} linked open tasks; not marking them done. If they really are finished in Todoist, complete them in Super Productivity.`;
      console.error('[todoist-sync]', msg);
      window.__todoistSyncStatus.lastWarning = msg;
      return;
    }

    let changed = false;
    for (const [spTaskId, entry] of missing) {
      await PluginAPI.updateTask(spTaskId, { isDone: true });
      map.tasks[spTaskId] = { ...entry, updated: Date.now(), doneSynced: true };
      changed = true;
      debugLog(
        '[todoist-sync] decision: marked SP task',
        spTaskId,
        'done - reason: Todoist task',
        entry.todoistId,
        'is no longer active on Todoist (completed or deleted there) but a sync delta reporting that was never received',
      );
    }
    if (changed) await saveMap(map);
  } catch (e) {
    console.error('[todoist-sync] failed to reconcile missed completions', e);
  }
}

// ---------------------------------------------------------------------------
// Push: SP -> Todoist
// ---------------------------------------------------------------------------

/** Mirrors content fields only (content/description/labels/due/duration).
 * project_id and section_id are NOT valid on Todoist's task-update endpoint -
 * moving a task requires the separate /move endpoint, handled by pushTaskToTodoist. */
async function buildTodoistContentFields(spTask, content, labelNames, isUpdate, keepRemoteDue) {
  return {
    content: content || '(untitled)',
    description: spTask.notes || '',
    labels: labelNames,
    // A task that repeats in Todoist keeps the due date Todoist manages.
    ...(keepRemoteDue ? {} : toTodoistDueFields(spTask, isUpdate)),
    ...toTodoistDurationFields(spTask),
  };
}

/** getTasks() only covers active tasks - fall back to the archive so a
 * completed parent can still be found when pushing one of its subtasks. */
async function getSpTaskById(taskId) {
  const active = await PluginAPI.getTasks();
  const found = active.find((t) => t.id === taskId);
  if (found) return found;
  const archived = await PluginAPI.getArchivedTasks();
  return archived.find((t) => t.id === taskId) || null;
}

/** Best-effort anti-duplicate guard for running this plugin actively on more
 * than one device against the same Todoist account. The id-map syncs via the
 * same Nextcloud/op-log mechanism as tasks, but on its own separate,
 * rate-limited/coalesced schedule (see SP's PluginUserPersistenceService) -
 * so another instance's brand-new task can arrive here via Nextcloud sync
 * *before* that instance's own map update mapping it to Todoist does. If
 * reconciliation runs in that narrow window, it would otherwise see "task
 * exists, no mapping yet" and create a duplicate. Checking for an existing
 * unmapped Todoist task with matching content first closes most of that
 * window - not all of it: two instances could still both check before either
 * has created, since Todoist's API has no atomic check-and-create. */
// Devices' clocks can differ; allow this much when comparing an SP task's
// creation time with Todoist's.
const ADOPT_CLOCK_SLACK_MS = 5 * 60 * 1000;

/** Looks for an unlinked Todoist task that is this SP task, so it is linked
 * instead of created twice. Returns { id, projectId, sectionId } or null.
 *
 * Same project (and section), or same parent for a subtask: an exact title
 * match is enough. That covers a link lost between devices and the first
 * sync of lists that already share tasks.
 *
 * Anywhere else in the account: only when exactly one unlinked task has the
 * title and Todoist created it after the SP task existed - i.e. it was pushed
 * from this task, moved, and then lost its link. An older task with the same
 * title (a common one like "Call mom") is a different task. */
async function findUnmappedTodoistTaskByContent(
  map,
  content,
  { projectId, sectionId, parentId, createdAt },
) {
  const isUnmappedMatch = (t) => {
    if (map.todoistTasks[String(t.id)]) return false; // already mapped to some SP task
    return t.content === content;
  };
  const found = (t) => ({
    id: String(t.id),
    projectId: t.project_id ? String(t.project_id) : null,
    sectionId: t.section_id ? String(t.section_id) : null,
  });
  // Errors propagate: creating the task anyway when the check failed is how
  // duplicates get made. The caller retries on a later poll.
  const scopedList = await listActiveTodoistTasks(parentId ? { parentId } : { projectId });
  const scopedMatch = scopedList.find(
    (t) =>
      isUnmappedMatch(t) &&
      (parentId || (t.section_id ? String(t.section_id) : null) === (sectionId || null)),
  );
  if (scopedMatch) return found(scopedMatch);
  if (parentId || !createdAt) return null;

  const matches = (await listActiveTodoistTasks({})).filter(isUnmappedMatch);
  if (matches.length !== 1) return null;
  const addedAt = matches[0].added_at ? new Date(matches[0].added_at).getTime() : NaN;
  return addedAt >= createdAt - ADOPT_CLOCK_SLACK_MS ? found(matches[0]) : null;
}

/** Single-flight guard, keyed by SP task id: a brand-new task's TASK_CREATE
 * hook push and a concurrently-running poll's reconcileUnmappedTasks() pass
 * can both see "not mapped yet" for the same task and both push it - the
 * hook's push hasn't saved a mapping by the time the poll's getTasks()
 * snapshot is taken, so there's nothing for the poll to see yet. Unlike the
 * findUnmappedTodoistTaskByContent() dedup check (which asks Todoist "does
 * this already exist"), that race is purely local and instantaneous, so it
 * needs a local lock, not a smarter remote check. Callers awaiting the same
 * in-flight push share its result instead of starting a second one. */
const _pushInFlight = new Map(); // spTaskId -> Promise<todoistId | null>

async function pushTaskToTodoist(spTask, reason) {
  // Queued in the current batch: reuse its temp id (lets a subtask name its
  // parent in the same request) rather than creating the task a second time.
  const pending = _batch && _batch.pendingBySpTask.get(spTask.id);
  if (pending) return pending;
  const inFlight = _pushInFlight.get(spTask.id);
  if (inFlight) {
    debugLog(
      '[todoist-sync] decision: joined already-in-flight push for SP task',
      spTask.id,
      'instead of starting a duplicate push - reason:',
      reason,
    );
    return inFlight;
  }
  const promise = pushTaskToTodoistImpl(spTask, reason).finally(() => {
    _pushInFlight.delete(spTask.id);
  });
  _pushInFlight.set(spTask.id, promise);
  return promise;
}

/** Done-state is handled by the complete/delete hooks, not here. */
async function pushTaskToTodoistImpl(spTask, reason) {
  if (spTask.repeatCfgId) {
    debugLog('[todoist-sync] skip push: recurring task sync is out of scope', spTask.id);
    return null;
  }

  const map = await loadMap();
  const existing = map.tasks[spTask.id];
  const isUpdate = !!(existing && existing.todoistId && !existing.deleted);

  const labelNames = [];
  for (const tagId of spTask.tagIds || []) {
    const entry = await ensureTodoistLabel(tagId);
    labelNames.push(entry.todoistName);
  }

  if (spTask.parentId) {
    // Subtasks inherit their project/section from the parent via parent_id -
    // no independent project/section resolution or move-endpoint handling.
    const parentTask = await getSpTaskById(spTask.parentId);
    if (!parentTask) {
      debugLog(
        '[todoist-sync] skip push: subtask',
        spTask.id,
        "- parent task couldn't be found locally",
      );
      return null;
    }
    const parentTodoistId = await pushTaskToTodoist(
      parentTask,
      'ensuring parent exists for subtask push',
    );
    if (!parentTodoistId) {
      debugLog(
        '[todoist-sync] skip push: subtask',
        spTask.id,
        '- parent',
        spTask.parentId,
        'could not be pushed (recurring or otherwise skipped)',
      );
      return null;
    }

    const contentFields = await buildTodoistContentFields(
      spTask,
      spTask.title,
      labelNames,
      isUpdate,
      !!(isUpdate && existing.recurring),
    );

    if (isUpdate) {
      await todoistRequest('POST', `/tasks/${existing.todoistId}`, contentFields);
      map.tasks[spTask.id] = { ...existing, updated: Date.now() };
      map.todoistTasks[existing.todoistId] = spTask.id;
      await saveMap(map);
      debugLog(
        '[todoist-sync] decision: updated Todoist subtask',
        existing.todoistId,
        '- reason:',
        reason,
      );
      return existing.todoistId;
    }

    const dup = await findUnmappedTodoistTaskByContent(map, contentFields.content, {
      parentId: parentTodoistId,
    });
    let todoistId;
    if (dup) {
      todoistId = dup.id;
      debugLog(
        '[todoist-sync] decision: adopted existing Todoist subtask',
        todoistId,
        'under',
        parentTodoistId,
        '(matches an unmapped task already there - likely pushed by another active instance) instead of creating a duplicate - reason:',
        reason,
      );
    } else if (canQueue()) {
      return queueTaskCreate(spTask.id, { ...contentFields, parent_id: parentTodoistId }, {});
    } else {
      const created = await todoistRequest('POST', '/tasks', {
        ...contentFields,
        parent_id: parentTodoistId,
      });
      todoistId = String(created.id);
      debugLog(
        '[todoist-sync] decision: created Todoist subtask',
        todoistId,
        'under',
        parentTodoistId,
        '- reason:',
        reason,
      );
    }
    map.tasks[spTask.id] = { todoistId, updated: Date.now() };
    map.todoistTasks[todoistId] = spTask.id;
    await saveMap(map);
    return todoistId;
  }

  const spProjectIdForLookup = spTask.projectId || INBOX_PROJECT_ID;
  if (!(await isProjectSynced(spProjectIdForLookup))) {
    debugLog(
      '[todoist-sync] skip push: task',
      spTask.id,
      '- project',
      spProjectIdForLookup,
      'is excluded from sync by settings',
    );
    return null;
  }
  const todoistProjectId = await ensureTodoistProjectForSpProject(spProjectIdForLookup);

  const { sectionName, content } = parseSectionPrefix(spTask.title);
  const todoistSectionId = sectionName
    ? await ensureTodoistSection(spProjectIdForLookup, todoistProjectId, sectionName)
    : null;

  const contentFields = await buildTodoistContentFields(
    spTask,
    content,
    labelNames,
    isUpdate,
    !!(isUpdate && existing.recurring),
  );

  if (isUpdate) {
    await todoistRequest('POST', `/tasks/${existing.todoistId}`, contentFields);

    const locationChanged =
      existing.lastProjectId !== todoistProjectId ||
      (existing.lastSectionId || null) !== todoistSectionId;
    if (locationChanged) {
      const moveBody = todoistSectionId
        ? { section_id: todoistSectionId }
        : { project_id: todoistProjectId };
      await todoistRequest('POST', `/tasks/${existing.todoistId}/move`, moveBody);
      debugLog(
        '[todoist-sync] decision: moved Todoist task',
        existing.todoistId,
        todoistSectionId ? `to section "${sectionName}"` : `to project ${todoistProjectId}`,
      );
    }

    map.tasks[spTask.id] = {
      ...existing,
      updated: Date.now(),
      lastProjectId: todoistProjectId,
      lastSectionId: todoistSectionId,
    };
    map.todoistTasks[existing.todoistId] = spTask.id;
    await saveMap(map);
    debugLog(
      '[todoist-sync] decision: updated Todoist task',
      existing.todoistId,
      '- reason:',
      reason,
    );
    return existing.todoistId;
  }

  const dup = await findUnmappedTodoistTaskByContent(map, contentFields.content, {
    projectId: todoistProjectId,
    sectionId: todoistSectionId,
    createdAt: spTask.created,
  });
  let todoistId;
  if (dup) {
    todoistId = dup.id;
    debugLog(
      '[todoist-sync] decision: adopted existing Todoist task',
      todoistId,
      '(matches an unmapped task already there - likely pushed by another active instance) instead of creating a duplicate - reason:',
      reason,
    );
    // Found elsewhere in the account: move it to where the SP task is now, so
    // both sides agree and a later pull doesn't move the SP task instead.
    if (dup.projectId !== todoistProjectId || dup.sectionId !== todoistSectionId) {
      await todoistRequest(
        'POST',
        `/tasks/${todoistId}/move`,
        todoistSectionId ? { section_id: todoistSectionId } : { project_id: todoistProjectId },
      );
      debugLog('[todoist-sync] decision: moved adopted Todoist task', todoistId);
    }
  } else if (canQueue()) {
    return queueTaskCreate(
      spTask.id,
      {
        ...contentFields,
        project_id: todoistProjectId,
        ...(todoistSectionId ? { section_id: todoistSectionId } : {}),
      },
      { lastProjectId: todoistProjectId, lastSectionId: todoistSectionId },
    );
  } else {
    const created = await todoistRequest('POST', '/tasks', {
      ...contentFields,
      project_id: todoistProjectId,
      ...(todoistSectionId ? { section_id: todoistSectionId } : {}),
    });
    todoistId = String(created.id);
    debugLog('[todoist-sync] decision: created Todoist task', todoistId, '- reason:', reason);
  }
  map.tasks[spTask.id] = {
    todoistId,
    updated: Date.now(),
    lastProjectId: todoistProjectId,
    lastSectionId: todoistSectionId,
  };
  map.todoistTasks[todoistId] = spTask.id;
  await saveMap(map);
  return todoistId;
}

// ---------------------------------------------------------------------------
// Pull: Todoist -> SP
// ---------------------------------------------------------------------------

// Suppresses push-hooks while a poll cycle writes pulled changes into SP, so
// we don't immediately push back what we just pulled. A genuine local edit
// that happens to land mid-poll could be missed by this pass, but it will be
// caught on the next poll's last-write-wins comparison.
let _isApplyingRemoteChanges = false;

async function ensureSpProjectForTodoistProject(remoteProject) {
  const map = await loadMap();
  const existingSpId = map.todoistProjects[String(remoteProject.id)];
  if (existingSpId) return existingSpId;

  if (remoteProject.inbox_project) {
    map.projects[INBOX_PROJECT_ID] = { todoistId: String(remoteProject.id), updated: Date.now() };
    map.todoistProjects[String(remoteProject.id)] = INBOX_PROJECT_ID;
    await saveMap(map);
    debugLog('[todoist-sync] decision: linked Todoist Inbox to SP Inbox');
    return INBOX_PROJECT_ID;
  }

  const spProjects = await PluginAPI.getAllProjects();
  const match = spProjects.find((p) => p.title.toLowerCase() === remoteProject.name.toLowerCase());
  let spProjectId;
  if (match) {
    spProjectId = match.id;
    debugLog('[todoist-sync] decision: linked existing SP project by name match', match.title);
  } else {
    spProjectId = await PluginAPI.addProject({ title: remoteProject.name });
    debugLog('[todoist-sync] decision: created SP project', remoteProject.name);
  }
  map.projects[spProjectId] = { todoistId: String(remoteProject.id), updated: Date.now() };
  map.todoistProjects[String(remoteProject.id)] = spProjectId;
  await saveMap(map);
  return spProjectId;
}

async function ensureSpTagForTodoistLabel(remoteLabel) {
  const map = await loadMap();
  const existingSpId = map.todoistLabels[remoteLabel.name.toLowerCase()];
  if (existingSpId) return existingSpId;

  const spTags = await PluginAPI.getAllTags();
  const match = spTags.find((t) => t.title.toLowerCase() === remoteLabel.name.toLowerCase());
  let spTagId;
  if (match) {
    spTagId = match.id;
    debugLog('[todoist-sync] decision: linked existing SP tag by name match', match.title);
  } else {
    spTagId = await PluginAPI.addTag({ title: remoteLabel.name });
    debugLog('[todoist-sync] decision: created SP tag', remoteLabel.name);
  }
  map.tags[spTagId] = {
    todoistId: remoteLabel.id != null ? String(remoteLabel.id) : null,
    todoistName: remoteLabel.name,
    updated: Date.now(),
  };
  map.todoistLabels[remoteLabel.name.toLowerCase()] = spTagId;
  await saveMap(map);
  return spTagId;
}

async function resolveSpProjectId(todoistProjectId) {
  if (!todoistProjectId) return null;
  const map = await loadMap();
  const known = map.todoistProjects[String(todoistProjectId)];
  if (known) return known;
  try {
    const remote = await todoistRequest('GET', `/projects/${todoistProjectId}`);
    return await ensureSpProjectForTodoistProject(remote);
  } catch (e) {
    console.error('[todoist-sync] could not resolve Todoist project', todoistProjectId, e);
    return null;
  }
}

async function resolveSpTagId(labelName) {
  const map = await loadMap();
  const known = map.todoistLabels[labelName.toLowerCase()];
  if (known) return known;
  // Not seen as a label of its own (e.g. a shared label from a collaborator):
  // link or create the SP tag now. Dropping it would remove the label from the
  // Todoist task on the next push from SP.
  return ensureSpTagForTodoistLabel({ id: null, name: labelName });
}

/** Pull-side mirror of findUnmappedTodoistTaskByContent: the same
 * multi-instance race applies in this direction too - another active
 * instance can create+map a new Todoist item locally before its map update
 * (synced separately, see the push-side comment) reaches this instance, so a
 * poll here could otherwise see "no local mapping yet" and create a
 * duplicate SP task for it. Only checks active tasks, not the archive -
 * matching a just-created duplicate there is the case that matters here. */
async function findUnmappedSpTaskByTitle(map, title, { projectId, parentId }) {
  try {
    const tasks = await PluginAPI.getTasks();
    const match = tasks.find((t) => {
      const existing = map.tasks[t.id];
      if (existing && existing.todoistId && !existing.deleted) return false; // already mapped
      if (t.title !== title) return false;
      if ((t.parentId || null) !== (parentId || null)) return false;
      if (!parentId && (t.projectId || null) !== (projectId || null)) return false;
      return true;
    });
    return match ? match.id : null;
  } catch (e) {
    console.error('[todoist-sync] failed to check for existing unmapped SP task', e);
    return null;
  }
}

async function applyRemoteTaskChange(item) {
  const map = await loadMap();
  const todoistId = String(item.id);
  const spTaskId = map.todoistTasks[todoistId];
  const entry = spTaskId && map.tasks[spTaskId];

  if (item.due && item.due.is_recurring) {
    // Recurring tasks are not synced. A linked task made recurring in Todoist
    // is flagged, so a push from SP never replaces its repeating due date
    // with a one-off one.
    if (entry && !entry.recurring) {
      map.tasks[spTaskId] = { ...entry, recurring: true };
      await saveMap(map);
    }
    return;
  }
  if (entry && entry.recurring) {
    const { recurring, ...rest } = entry; // no longer recurring in Todoist
    map.tasks[spTaskId] = rest;
    await saveMap(map);
  }

  if (item.is_deleted) {
    if (spTaskId && map.tasks[spTaskId] && !map.tasks[spTaskId].deleted) {
      // map.todoistTasks can carry more than one todoistId pointing at the
      // same spTaskId - a leftover from an earlier duplicate-creation bug,
      // where each duplicate push added its own entry without removing the
      // last one. Only the id in map.tasks[spTaskId] is the task's current,
      // authoritative Todoist link; deleting any OTHER (orphaned) duplicate
      // must not flip the real task to done.
      const isCurrentMapping = map.tasks[spTaskId].todoistId === todoistId;
      if (isCurrentMapping) {
        await PluginAPI.updateTask(spTaskId, { isDone: true });
        map.tasks[spTaskId] = { ...map.tasks[spTaskId], deleted: true, updated: Date.now() };
        debugLog(
          '[todoist-sync] decision: marked SP task',
          spTaskId,
          'done - reason: Todoist task',
          todoistId,
          'was deleted; marking done is less destructive than deleting',
        );
      } else {
        debugLog(
          '[todoist-sync] decision: removed stale mapping for Todoist task',
          todoistId,
          '- reason: deleted, but it was not SP task',
          spTaskId,
          "'s current mapping (an orphaned duplicate) - SP task left untouched",
        );
      }
      delete map.todoistTasks[todoistId];
      await saveMap(map);
    }
    return;
  }

  // Caller (pollTodoist) processes items in parent-before-child passes, so
  // the parent should already be mapped by the time a subtask is reached.
  let spParentId = null;
  if (item.parent_id) {
    spParentId = map.todoistTasks[String(item.parent_id)] || null;
    if (!spParentId) {
      debugLog(
        '[todoist-sync] skip: subtask',
        todoistId,
        '- parent',
        item.parent_id,
        'not yet mapped locally (will retry once the parent syncs)',
      );
      return;
    }
  }

  const projectId = await resolveSpProjectId(item.project_id);
  const spProjectIdForLookup = projectId || INBOX_PROJECT_ID;
  if (!(await isProjectSynced(spProjectIdForLookup))) {
    debugLog(
      '[todoist-sync] skip: task',
      todoistId,
      '- project',
      spProjectIdForLookup,
      'is excluded from sync by settings',
    );
    return;
  }
  // Subtasks inherit their section from the parent in Todoist - only
  // top-level tasks get the "[Section] " title prefix.
  const sectionName =
    !item.parent_id && item.section_id
      ? await resolveTodoistSectionName(item.section_id, spProjectIdForLookup)
      : null;
  const title = withSectionPrefix(sectionName, item.content);
  const tagIds = [];
  for (const labelName of item.labels || []) {
    const tagId = await resolveSpTagId(labelName);
    if (tagId) tagIds.push(tagId);
  }
  const { dueDay, dueWithTime } = fromTodoistDue(item.due);

  if (!spTaskId) {
    const dupSpId = await findUnmappedSpTaskByTitle(map, title, {
      projectId,
      parentId: spParentId,
    });
    let newId;
    if (dupSpId) {
      newId = dupSpId;
      // Bring it fully in line with the incoming item, since it may only
      // have whatever partial fields the other instance's hook pushed.
      await PluginAPI.updateTask(newId, {
        notes: item.description || '',
        // SP rejects any projectId on a subtask: it follows its parent.
        ...(!spParentId && projectId ? { projectId } : {}),
        tagIds,
        dueDay: dueDay || undefined,
        dueWithTime: dueWithTime || undefined,
        isDone: !!item.checked,
      });
      debugLog(
        '[todoist-sync] decision: adopted existing unmapped SP task',
        newId,
        '(likely created by another active instance) instead of creating a duplicate - reason: new Todoist task',
        todoistId,
        'seen on pull',
      );
    } else {
      newId = await PluginAPI.addTask({
        title,
        notes: item.description || undefined,
        projectId,
        tagIds,
        parentId: spParentId || undefined,
        dueDay: dueDay || undefined,
        isDone: !!item.checked,
        timeEstimate: todoistDurationToMsForImport(item.duration),
        ...KEEP_TITLE,
      });
      // addTask takes no time of day, so set it separately.
      if (dueWithTime) await PluginAPI.updateTask(newId, { dueWithTime });
      debugLog(
        '[todoist-sync] decision: created SP task',
        newId,
        '- reason: new Todoist task',
        todoistId,
        'seen on pull',
      );
    }
    map.tasks[newId] = {
      todoistId,
      updated: Date.now(),
      lastProjectId: item.project_id ? String(item.project_id) : null,
      lastSectionId: item.section_id ? String(item.section_id) : null,
    };
    map.todoistTasks[todoistId] = newId;
    await saveMap(map);
    return;
  }

  const spTasks = await PluginAPI.getTasks();
  const spTask = spTasks.find((t) => t.id === spTaskId);
  if (!spTask) return; // locally deleted; the taskDelete hook already handled the Todoist side

  const remoteUpdated = item.updated_at ? new Date(item.updated_at).getTime() : 0;
  const localUpdated = spTask.updated || spTask.created || 0;
  const lastSynced = (map.tasks[spTaskId] && map.tasks[spTaskId].updated) || 0;
  const localChangedSinceSync = localUpdated > lastSynced;
  const remoteChangedSinceSync = remoteUpdated > lastSynced;
  // Todoist doesn't reliably bump updated_at when a task is just (un)checked,
  // so the done flag can't be gated behind the same "did it change" check as
  // the content fields below - item appearing in this delta at all already
  // means something changed server-side, so reconcile isDone unconditionally.
  const doneMismatch = !!item.checked !== !!spTask.isDone;

  // Same problem as the done flag above: moving a task to another Todoist
  // project/section also doesn't reliably bump updated_at, so it can't be
  // gated behind remoteChangedSinceSync either - compare against the map's
  // own record of where this task last was instead.
  const mapEntry = map.tasks[spTaskId] || {};
  const remoteProjectIdStr = item.project_id ? String(item.project_id) : null;
  const remoteSectionIdStr = item.section_id ? String(item.section_id) : null;
  const locationChanged =
    (mapEntry.lastProjectId || null) !== remoteProjectIdStr ||
    (mapEntry.lastSectionId || null) !== remoteSectionIdStr;

  // SP rejects any projectId on a subtask: it follows its parent.
  const projectChange = !spTask.parentId && projectId ? { projectId } : {};

  const applyDoneState = async () => {
    if (!doneMismatch) return;
    await PluginAPI.updateTask(spTaskId, { isDone: !!item.checked });
    map.tasks[spTaskId] = { ...map.tasks[spTaskId], doneSynced: !!item.checked };
    await saveMap(map);
  };

  const applyLocationChange = async () => {
    await PluginAPI.updateTask(spTaskId, { title, ...projectChange }, KEEP_TITLE);
    map.tasks[spTaskId] = {
      ...map.tasks[spTaskId],
      lastProjectId: remoteProjectIdStr,
      lastSectionId: remoteSectionIdStr,
      updated: Date.now(),
    };
    await saveMap(map);
    debugLog(
      '[todoist-sync] decision: moved SP task',
      spTaskId,
      '- reason: Todoist task',
      todoistId,
      'moved remotely',
    );
  };

  if (localChangedSinceSync && remoteChangedSinceSync) {
    if (localUpdated >= remoteUpdated) {
      debugLog(
        '[todoist-sync] decision: conflict on task',
        spTaskId,
        '/',
        todoistId,
        '- both sides changed since last sync, local is newer - keeping SP version (it will push out on its own hook)',
      );
      await applyDoneState();
      if (locationChanged) await applyLocationChange();
      return;
    }
    debugLog(
      '[todoist-sync] decision: conflict on task',
      spTaskId,
      '/',
      todoistId,
      '- both sides changed since last sync, remote is newer - applying Todoist version',
    );
  } else if (!remoteChangedSinceSync) {
    await applyDoneState();
    if (locationChanged) await applyLocationChange();
    return; // nothing else new from Todoist
  }

  const remoteEstimateMs = todoistDurationToMs(item.duration);
  const updates = {
    title,
    notes: item.description || '',
    ...projectChange,
    tagIds,
    dueDay,
    dueWithTime,
    // Only touch the estimate when Todoist actually has a duration set - an
    // absent duration on an update should leave a locally-set estimate alone.
    ...(remoteEstimateMs != null ? { timeEstimate: remoteEstimateMs } : {}),
  };
  await PluginAPI.updateTask(spTaskId, updates, KEEP_TITLE);
  await applyDoneState();
  map.tasks[spTaskId] = {
    todoistId,
    doneSynced: !!item.checked,
    updated: Date.now(),
    lastProjectId: item.project_id ? String(item.project_id) : null,
    lastSectionId: item.section_id ? String(item.section_id) : null,
  };
  await saveMap(map);
  debugLog(
    '[todoist-sync] decision: updated SP task',
    spTaskId,
    '- reason: Todoist task',
    todoistId,
    'changed remotely',
  );
}

/** Processes a batch of Sync API items in parent-before-child order, so a
 * subtask's parent is already mapped by the time applyRemoteTaskChange()
 * looks it up. Handles arbitrary nesting depth via repeated passes: each
 * pass applies whatever items now have a resolvable parent, and stops once
 * a pass makes no progress (any leftovers have a parent that never resolved
 * this cycle, e.g. it's a subtask/recurring task itself and was skipped).
 *
 * Each item is applied in its own try/catch so one bad item (e.g. a
 * transient API error while resolving its section/project) can't abort the
 * rest of the batch. Returns true if every item that was attempted
 * succeeded - pollTodoist uses that to decide whether it's safe to advance
 * the sync_token, so a failed item gets retried (alongside everything else,
 * harmlessly re-applied) on the next poll instead of being silently lost. */
async function applyRemoteTaskChangesInDependencyOrder(items) {
  const pending = [...items];
  let progressed = true;
  let hadFailure = false;
  while (pending.length && progressed) {
    progressed = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const item = pending[i];
      if (item.parent_id) {
        const map = await loadMap();
        if (!map.todoistTasks[String(item.parent_id)]) continue; // retry next pass
      }
      try {
        await applyRemoteTaskChange(item);
      } catch (e) {
        console.error('[todoist-sync] failed to apply remote change for task', item.id, e);
        hadFailure = true;
      }
      pending.splice(i, 1);
      progressed = true;
    }
  }
  for (const item of pending) {
    debugLog(
      '[todoist-sync] skip: task',
      item.id,
      "- parent",
      item.parent_id,
      'never resolved this poll cycle',
    );
  }
  return !hadFailure;
}

/** Throws on failure - callers that need to report success/failure (e.g. a
 * manual "Sync Now" button) should call this directly. Background/interval
 * callers should use `runPollSafely` instead so a failure doesn't kill the timer.
 *
 * Guarded against overlapping with itself: a slow poll (e.g. a large initial
 * backlog) can still be running when the next interval tick - or a manual
 * "Sync Now" click - fires. Two concurrent runs would race on the same
 * sync_token read/write and id map, so a second call while one is already in
 * flight fails fast instead of silently corrupting that shared state. */
let _isPolling = false;

async function pollTodoist() {
  if (_isPolling) {
    throw new Error('A Todoist sync is already in progress.');
  }
  _isPolling = true;
  try {
    const token = await PluginAPI.getSecret(TOKEN_SECRET_KEY);
    if (!token) {
      debugLog('[todoist-sync] poll skipped: no token configured');
      return;
    }
    debugLog('[todoist-sync] poll: starting');
    await reconcileNewProjectsAndTags();
    await reconcileUnmappedTasks();

    const state = await loadSyncState();
    const res = await todoistRequest('POST', '/sync', {
      sync_token: state.syncToken || '*',
      resource_types: ['items', 'projects', 'labels'],
    });

    _isApplyingRemoteChanges = true;
    let itemsOk = true;
    try {
      for (const p of res.projects || []) {
        if (p.is_deleted) continue;
        await ensureSpProjectForTodoistProject(p);
      }
      for (const l of res.labels || []) {
        if (l.is_deleted) continue;
        await ensureSpTagForTodoistLabel(l);
      }
      itemsOk = await applyRemoteTaskChangesInDependencyOrder(res.items || []);
      await reconcileMissedCompletions();
    } finally {
      _isApplyingRemoteChanges = false;
    }

    // Only advance past this delta once every item in it has been applied -
    // otherwise a failed item would never be offered again on a later poll.
    _backoffMs = 0; // a full poll got through
    if (itemsOk) {
      state.syncToken = res.sync_token || state.syncToken;
      await saveSyncState(state);
    } else {
      debugLog(
        '[todoist-sync] poll: not advancing sync token - one or more items failed to apply (will retry next poll)',
      );
    }
    debugLog(
      '[todoist-sync] poll: done. items:',
      (res.items || []).length,
      'projects:',
      (res.projects || []).length,
      'labels:',
      (res.labels || []).length,
    );
  } finally {
    _isPolling = false;
  }
}

async function runPollSafely() {
  if (_isPolling) {
    debugLog('[todoist-sync] poll skipped: previous poll still in progress');
    return;
  }
  if (isRateLimited()) {
    debugLog('[todoist-sync] poll skipped: waiting out the Todoist rate limit');
    return;
  }
  try {
    await pollTodoist();
    window.__todoistSyncStatus.lastPollAt = Date.now();
    window.__todoistSyncStatus.lastPollOk = true;
    window.__todoistSyncStatus.lastError = null;
  } catch (e) {
    console.error('[todoist-sync] poll failed', e);
    window.__todoistSyncStatus.lastPollAt = Date.now();
    window.__todoistSyncStatus.lastPollOk = false;
    window.__todoistSyncStatus.lastError = String((e && e.message) || e);
  }
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

PluginAPI.registerHook(PluginAPI.Hooks.TASK_CREATED, async (payload) => {
  debugLog('[todoist-sync] hook: taskCreated', payload.taskId || payload.taskIds);
  if (_isApplyingRemoteChanges) {
    debugLog('[todoist-sync] skip push: change originated from our own Todoist pull');
    return;
  }
  try {
    await pushTaskToTodoist(payload.task, 'SP task created');
  } catch (e) {
    console.error('[todoist-sync] failed to push new SP task', payload.taskId, e);
  }
});

PluginAPI.registerHook(PluginAPI.Hooks.TASK_UPDATE, async (payload) => {
  debugLog('[todoist-sync] hook: taskUpdate', payload.taskId || payload.taskIds);
  if (_isApplyingRemoteChanges) {
    debugLog('[todoist-sync] skip push: change originated from our own Todoist pull');
    return;
  }
  // payload.changes carries the intended mutation (e.g. dueDay from dragging a
  // task onto "Today" in the planner) even when SP's own reducer doesn't write
  // it onto the task entity - planTaskForDay only adds the task to the virtual
  // TODAY_TAG's task list for the "today" case, leaving task.dueDay untouched.
  // Merging changes on top of task ensures we push what the user actually did.
  const effectiveTask = { ...payload.task, ...payload.changes };
  try {
    if (payload.changes && payload.changes.isDone === false) {
      const entry = (await loadMap()).tasks[effectiveTask.id];
      if (entry && entry.todoistId && !entry.deleted) {
        await reopenTodoistTask(entry.todoistId, effectiveTask.id);
      }
    }
    await pushTaskToTodoist(effectiveTask, 'SP task updated');
  } catch (e) {
    console.error('[todoist-sync] failed to push updated SP task', payload.taskId, e);
  }
});

PluginAPI.registerHook(PluginAPI.Hooks.TASK_COMPLETE, async (payload) => {
  debugLog('[todoist-sync] hook: taskComplete', payload.taskId || payload.taskIds);
  if (_isApplyingRemoteChanges) {
    debugLog('[todoist-sync] skip: change originated from our own Todoist pull');
    return;
  }
  const task = payload.task;
  try {
    const todoistId = await pushTaskToTodoist(task, 'SP task completed (content sync before close)');
    if (!todoistId) return; // subtask/recurring, push was skipped
    const timeStr = formatDuration(task.timeSpent);
    await todoistRequest('POST', '/comments', {
      task_id: todoistId,
      content: `Time spent: ${timeStr}`,
    });
    debugLog(
      '[todoist-sync] decision: comment posted on Todoist task',
      todoistId,
      '- reason: SP task',
      task.id,
      'completed, time spent',
      timeStr,
    );
    await todoistRequest('POST', `/tasks/${todoistId}/close`, undefined);
    const map = await loadMap();
    if (map.tasks[task.id]) {
      map.tasks[task.id] = { ...map.tasks[task.id], doneSynced: true };
      await saveMap(map);
    }
    debugLog(
      '[todoist-sync] decision: closed Todoist task',
      todoistId,
      '- reason: SP task',
      task.id,
      'was marked done',
    );
  } catch (e) {
    console.error('[todoist-sync] failed to sync completion for SP task', task.id, e);
  }
});

PluginAPI.registerHook(PluginAPI.Hooks.TASK_DELETE, async (payload) => {
  debugLog('[todoist-sync] hook: taskDelete', payload.taskId || payload.taskIds);
  if (_isApplyingRemoteChanges) {
    debugLog('[todoist-sync] skip: change originated from our own Todoist pull');
    return;
  }
  // A single delete carries `taskId`, a bulk delete carries `taskIds`.
  for (const taskId of payload.taskIds || [payload.taskId]) {
    const map = await loadMap();
    const existing = map.tasks[taskId];
    if (!existing || !existing.todoistId || existing.deleted) continue;
    try {
      await todoistRequest('POST', `/tasks/${existing.todoistId}/close`, undefined);
      debugLog(
        '[todoist-sync] decision: closed (not deleted) Todoist task',
        existing.todoistId,
        '- reason: SP task',
        taskId,
        'was deleted; closing is less destructive',
      );
      delete map.todoistTasks[existing.todoistId];
      map.tasks[taskId] = { ...existing, deleted: true, updated: Date.now() };
      await saveMap(map);
    } catch (e) {
      console.error('[todoist-sync] failed to close Todoist task after SP delete', taskId, e);
    }
  }
});

PluginAPI.registerHook(PluginAPI.Hooks.PROJECT_LIST_UPDATE, async (payload) => {
  debugLog('[todoist-sync] hook: projectListUpdate', payload.action);
  if (_isApplyingRemoteChanges) return;
  await reconcileNewProjectsAndTags();
});

// ---------------------------------------------------------------------------
// Config UI
// ---------------------------------------------------------------------------

let _pollTimer = null;

async function startPolling() {
  if (_pollTimer) clearInterval(_pollTimer);
  const settings = await loadSettings();
  const intervalMs = settings.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
  _pollTimer = setInterval(() => {
    runPollSafely();
  }, intervalMs);
  debugLog('[todoist-sync] polling every', Math.round(intervalMs / 1000), 'seconds');
  runPollSafely();
}

if (PluginAPI.onUnload) {
  PluginAPI.onUnload(() => {
    if (_pollTimer) clearInterval(_pollTimer);
  });
}

async function openConfigDialog() {
  const existingToken = await PluginAPI.getSecret(TOKEN_SECRET_KEY);
  const hasToken = !!existingToken;
  const settings = await loadSettings();
  const currentMinutes = Math.round(
    (settings.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS) / 60000,
  );

  // null means "no filter configured yet" - every project (including ones
  // created after this dialog was last saved) counts as checked.
  const syncedProjectIds = settings.syncedProjectIds || null;
  const isChecked = (id) => !syncedProjectIds || syncedProjectIds.includes(id);

  const spProjects = (await PluginAPI.getAllProjects())
    .filter((p) => !p.isArchived)
    .sort((a, b) => a.title.localeCompare(b.title));
  // getAllProjects() already includes Inbox as a real entry (its id is the
  // same INBOX_PROJECT_ID sentinel used elsewhere) - only add a synthetic
  // one as a fallback if some SP version doesn't surface it that way.
  const hasInboxRow = spProjects.some((p) => p.id === INBOX_PROJECT_ID);
  const projectRows = [
    ...(hasInboxRow ? [] : [{ id: INBOX_PROJECT_ID, title: 'Inbox' }]),
    ...spProjects,
  ]
    .map(
      (p) => `
      <label style="display:block;">
        <input type="checkbox" ${PROJECT_CHECKBOX_DATA_ATTR}="${escapeHtml(p.id)}" ${
          isChecked(p.id) ? 'checked' : ''
        } />
        ${escapeHtml(p.title)}
      </label>`,
    )
    .join('');

  const buttons = [
    { label: 'Cancel' },
    {
      label: 'Sync Now',
      onClick: async () => {
        if (!hasToken) {
          PluginAPI.showSnack({ msg: 'Add a Todoist API token first.', type: 'WARNING' });
          return;
        }
        if (_isPolling) {
          PluginAPI.showSnack({ msg: 'A sync is already in progress.', type: 'INFO' });
          return;
        }
        PluginAPI.showSnack({ msg: 'Syncing with Todoist…', type: 'INFO' });
        try {
          await pollTodoist();
          PluginAPI.showSnack({ msg: 'Todoist sync complete.', type: 'SUCCESS' });
        } catch (e) {
          console.error('[todoist-sync] manual sync failed', e);
          PluginAPI.showSnack({ msg: 'Todoist sync failed - see console.', type: 'ERROR' });
        }
      },
    },
    {
      label: 'Save',
      color: 'primary',
      raised: true,
      onClick: async () => {
        const tokenInput = document.getElementById(TOKEN_INPUT_ID);
        const value = tokenInput && tokenInput.value ? tokenInput.value.trim() : '';
        if (value) {
          await PluginAPI.setSecret(TOKEN_SECRET_KEY, value);
          window.__todoistSyncStatus.tokenConfigured = true;
          debugLog('[todoist-sync] token saved');
        }

        const intervalInput = document.getElementById(INTERVAL_INPUT_ID);
        const minutes = intervalInput ? parseInt(intervalInput.value, 10) : NaN;

        const checkboxes = Array.from(
          document.querySelectorAll(`#${PROJECTS_LIST_ID} [${PROJECT_CHECKBOX_DATA_ATTR}]`),
        );
        const newSettings = await loadSettings();
        if (!isNaN(minutes) && minutes > 0) {
          newSettings.pollIntervalMs = minutes * 60000;
        }
        if (checkboxes.length) {
          const checkedIds = checkboxes
            .filter((cb) => cb.checked)
            .map((cb) => cb.getAttribute(PROJECT_CHECKBOX_DATA_ATTR));
          // Every box checked = no restriction (store null so future new
          // projects are included automatically, same as before this
          // setting existed); otherwise persist the explicit allow-list.
          newSettings.syncedProjectIds =
            checkedIds.length === checkboxes.length ? null : checkedIds;
        }
        await saveSettings(newSettings);

        PluginAPI.showSnack({ msg: 'Todoist Sync settings saved.', type: 'SUCCESS' });

        if (await PluginAPI.getSecret(TOKEN_SECRET_KEY)) {
          startPolling();
        }
      },
    },
  ];

  if (hasToken) {
    buttons.splice(1, 0, { label: 'Clear Token', color: 'warn' });
  }

  const result = await PluginAPI.openDialog({
    title: 'Todoist Sync — Settings',
    htmlContent: `
      <p>${
        hasToken
          ? 'A Todoist API token is currently saved on this device.'
          : 'No Todoist API token is saved yet.'
      }</p>
      <label for="${TOKEN_INPUT_ID}">Todoist API Token</label>
      <input id="${TOKEN_INPUT_ID}" type="password" placeholder="Paste your Todoist personal API token" style="width: 100%;" />
      <p class="text-muted">Find this in Todoist under Settings &rarr; Integrations &rarr; Developer.</p>
      <label for="${INTERVAL_INPUT_ID}" style="display:block; margin-top: var(--s2);">Poll interval (minutes)</label>
      <input id="${INTERVAL_INPUT_ID}" type="number" min="1" value="${currentMinutes}" style="width: 100%;" />
      <label style="display:block; margin-top: var(--s2);">Projects to sync with Todoist</label>
      <p class="text-muted">Unchecked projects are skipped entirely - no tasks are pushed or pulled for them. Leave everything checked to sync every project (including ones you add later).</p>
      <div id="${PROJECTS_LIST_ID}">${projectRows}</div>
    `,
    buttons,
  });

  if (result === 'Clear Token') {
    await PluginAPI.deleteSecret(TOKEN_SECRET_KEY);
    window.__todoistSyncStatus.tokenConfigured = false;
    debugLog('[todoist-sync] token cleared');
    PluginAPI.showSnack({ msg: 'Todoist token cleared.', type: 'INFO' });
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
  }
}

PluginAPI.registerConfigHandler(() => {
  openConfigDialog();
});

if (PluginAPI.onReady) {
  PluginAPI.onReady(async () => {
    debugLog('[todoist-sync] onReady fired');
    const token = await PluginAPI.getSecret(TOKEN_SECRET_KEY);
    window.__todoistSyncStatus.tokenConfigured = !!token;
    debugLog('[todoist-sync] token present on load:', !!token);
    if (token) {
      startPolling();
    }
  });
}
