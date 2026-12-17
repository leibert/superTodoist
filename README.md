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
- [Docker](#docker)
- [License](#license)

## Prerequisites

Super Productivity `20.0.0+` (desktop app or a web build) and a Todoist account.

## Layout

```
todoist-sync-plugin/       the plugin itself (manifest.json, plugin.js)
todoist-sync-plugin.zip    the packaged plugin to install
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

## Docker

The Docker setup that runs Super Productivity headless 24/7 with this plugin is on the [`docker-deployment`](https://github.com/leibert/superTodoist/tree/docker-deployment) branch while the plugin itself gets the focus here.

## License

[MIT](LICENSE)
