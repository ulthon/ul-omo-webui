# ul-omo-webui

The self-hosted web workbench for **OmO Native** — works out of the box on desktop and mobile browsers.

[![npm](https://img.shields.io/npm/v/@ulthon/ul-omo-webui?style=flat-square&logo=npm)](https://www.npmjs.com/package/@ulthon/ul-omo-webui)
[![License](https://img.shields.io/badge/license-Apache--2.0-2f81f7?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=nodedotjs)](https://www.npmjs.com/package/@ulthon/ul-omo-webui)

[中文版](README.zh-CN.md)

<img src="docs/screenshots/en/desktop-session.png" alt="Desktop (1920x1080): session list, chat stream with tool cards, right rail with tasks, notes and stats" width="880">

## What it is

A web client that runs next to the engine: a Hono Node server serving a React 19 + Vite SPA. REST for upstream actions, SSE for the downstream event stream. Sessions run on the server, so locking your phone or killing the browser never interrupts an agent run; refresh and pick up where you left off.

| At a glance | |
| --- | --- |
| **Server-run sessions** | Turns keep running without a browser; engines are managed per project (spawn, restart, idle reclaim) |
| **Files in the panel** | File tree, read-only preview, upload/download/edit, @-mention files into chat |
| **Read-only Git view** | Uncommitted-changes overview with diff rendering |
| **Every turn rendered** | Tool cards, diffs, thinking blocks, todos, subagents, question and permission cards (allow/deny/always), memory and stats panels |
| **Built for long sessions** | Incremental SSE rendering, virtualized list, windowed history keeps 200 MB+ session files usable |
| **Desktop and mobile** | One install, both layouts; touch-friendly cards |

Key features:

- Multi-session management: sidebar list with create, switch, delete, search, pin, archive, sort, unread counts and run-state badges
- Chat stream: incremental SSE rendering, Markdown and code highlighting (Shiki), collapsible thinking blocks, virtualized long sessions
- Tool call cards: name, argument summary, run status, collapsed results, diff views (react-diff-view)
- Permission prompts: card style allow/deny/always-allow, touch friendly
- Structured rendering of todos, subagent panel, question cards, memory panel, stats panel
- File tree with read-only preview and @-mentions into chat; built-in file management (upload/download/edit)
- Read-only Git view: uncommitted changes overview (git status/diff rendering)
- Project management: sessions grouped by working directory, per-project agent/model preferences, engine lifecycle managed by the server (per-project spawn, restart, idle reclaim)
- Auto session titles, cross-device input drafts, basic commands (/compact /clear /new /undo), stop button

## Quick Start

Prerequisites: Node.js >= 24 (the server uses node:sqlite) and a working npm registry.

Install and run (global package, ready to use):

```bash
npm install -g @ulthon/ul-omo-webui
ul-omo-webui
```

The server listens on `0.0.0.0:7788` by default; open <http://localhost:7788> in a browser. On first start, if `UL_OMO_WEBUI_PASSWORD` is not set, a random password is generated, printed to the console and written to the `password` file in the data directory — use it to sign in.

Run as a daemon (systemd-managed, auto-start on boot, auto-restart on crash) — a user-level service under your normal account is the recommended form; no root required:

```bash
ul-omo-webui startup enable     # user-level service; enable also tries to turn on lingering
ul-omo-webui startup status     # check service status
ul-omo-webui startup disable    # stop and remove
```

- Auto-start at boot (running with no one logged in) needs lingering enabled: if `enable` prints a linger warning, run `sudo loginctl enable-linger $USER` once — the only sudo step, and it is system configuration; the service itself keeps running as your user.
- The service runs as your user with data in your home directory (Linux default `~/.local/share/ul-omo-webui`). The web panel includes file management and command execution, so a normal user account keeps its reach limited to what that user can access.

A system-level service (`--system`, running as root) is for cases that genuinely need root ownership — note that a web panel running as root widens the security exposure. When npm's global prefix lives under a user directory (nvm, custom prefix), sudo's fixed PATH cannot find the command; call it by absolute path:

```bash
sudo "$(which ul-omo-webui)" startup enable --system
ul-omo-webui startup status --system
sudo "$(which ul-omo-webui)" startup disable --system
```

A system-level service keeps its data under `/root/.local/share/ul-omo-webui` (get the login password from first-start logs or the `password` file there); re-run `enable` after a Node version switch (nvm changes paths) or env var changes.

Upgrading: check and self-update in one click from the Settings page (npm global reinstall + self-healing restart); or from a terminal, `npm install -g @ulthon/ul-omo-webui@latest` then `systemctl restart ul-omo-webui` (system-level service; for a user-level service use `systemctl --user restart ul-omo-webui`).

## Environment variables

Every user-facing env var the server reads (sources: `server/src/config.ts`, `obs/logger.ts`, `auth/password.ts`, `api/perf.ts` + `conf/diagnostics-flags.ts`, `api/http.ts`, `conf/config-store.ts`, `title-gen.ts`, `engine/schedule-runner.ts`, `engine/process-manager.ts`, `api/routes-memory.ts` + `lib/runtime-retention.ts`, `startup.ts`). Not listed: internal/QA override vars of the update module (`UL_OMO_WEBUI_UPDATE_REGISTRY`, `UL_OMO_WEBUI_UPDATE_PKG`, `UL_OMO_WEBUI_UPDATE_CURRENT_OVERRIDE`, `UL_OMO_WEBUI_UPDATE_ENGINE_PKG`, `UL_OMO_WEBUI_UPDATE_ENGINE_BIN`, `UL_OMO_WEBUI_UPDATE_RESTART_CMD` from `update/checker.ts` / `update/installer.ts`) — leave them unset in normal deployments.

| Variable | Default | Purpose |
|---|---|---|
| UL_OMO_WEBUI_HOST | 0.0.0.0 | Listen address |
| UL_OMO_WEBUI_PORT | 7788 | Listen port, invalid values abort startup |
| UL_OMO_WEBUI_DATA_DIR | source form server/data; npm install form platform data dir (Linux follows XDG_DATA_HOME, default ~/.local/share/ul-omo-webui; macOS Application Support; Windows APPDATA) | Runtime data dir (meta db, logs, PID registry, password file) |
| UL_OMO_WEBUI_STATIC_DIR | web/dist in source form | On-disk static dir, only read in source form or when explicitly set; installed builds use embedded assets |
| UL_OMO_WEBUI_META_DB | DATA_DIR/meta.db | Meta database (sqlite) path |
| UL_OMO_WEBUI_AGENT_DIR | ~/.omo/agent | Engine agent dir (credentials, custom models, session store), shared by spawn and SDK path resolution |
| UL_OMO_WEBUI_SITE_NAME | unset | Custom site name, injected into the tab title and top bar / login page; empty string counts as unset |
| UL_OMO_WEBUI_PASSWORD | randomly generated on first start, written to DATA_DIR/password | Login password |
| UL_OMO_WEBUI_LOG_LEVEL | info | Log level (trace/debug/info/warn/error) |
| UL_OMO_WEBUI_LOG_FILE | on | File logging toggle (0/false/no/off disables); dir is DATA_DIR/logs, daily rotation, 7 day retention |
| UL_OMO_WEBUI_DEBUG_SSE | off | SSE diagnostics logging (connections, state transitions, frame writes) |
| UL_OMO_WEBUI_DEBUG_PERF | off | Performance instrumentation logging (switch-path latency attribution) |
| UL_OMO_WEBUI_SLOW_MS | 1000 | Slow request threshold in milliseconds |
| UL_OMO_WEBUI_FS_UPLOAD_MAX_BYTES | 1073741824 (1 GiB) | Built-in file manager upload cap; invalid values warn and fall back |
| UL_OMO_WEBUI_CONFIG_DIR | ~/.config/ul-omo-webui | Global config store directory |
| UL_OMO_WEBUI_TITLE_BASEURL | https://api.z.ai/api/coding/paas/v4/chat/completions | API endpoint for auto session titles |
| UL_OMO_WEBUI_TITLE_MODEL | zai-coding-cn/glm-5.3-flash | Model used for auto titles |
| UL_OMO_WEBUI_TITLE_LANG | follows settings (zh) | Auto title language, only zh/en accepted |
| UL_OMO_WEBUI_SCHEDULE_DELIVER_URL | unset | Webhook URL for scheduled task result delivery |
| UL_OMO_WEBUI_SCHEDULE_DELIVER_TOKEN | unset | Bearer token for the delivery webhook |
| SENPI_ENGINE_PROBE_GATE | off | Engine process probe gate switch (read by the process manager) |
| OMO_MEMORY_HOME | ~/.omo/memory | Memory directory (read by memory routes and runtime retention) |

Also: `XDG_DATA_HOME` (Linux) and `APPDATA` (Windows) indirectly affect data dir defaults; a systemd user unit carries the `PATH` captured at enable time (engine child processes spawn node by name).

## Directory layout

```
ul-omo-webui/
├── server/            # Hono Node server
│   ├── src/           # entry cli.ts/index.ts, config.ts, engine/ (process manager), api/ (REST+SSE routes), auth/, db/, obs/
│   ├── test/          # vitest suites
│   └── dist/          # build output (gitignored)
├── web/               # React + Vite SPA
│   ├── src/components/chat/   # chat UI components: sessions, message stream, tool cards, permissions, todos, subagents
│   ├── tests/         # vitest suites
│   └── dist/          # build output (gitignored)
├── docs/              # design docs
├── scripts/           # build scripts (build-package.mjs: esbuild bundling; build-binary.ts)
└── deploy/            # deployment helpers
```

## Docs

- [01-功能清单.md](docs/01-功能清单.md): feature scope and boundaries (Chinese)
- [03-架构设计.md](docs/03-架构设计.md): overall architecture and engine adapter (Chinese)
- Built-in updater: check for new versions and self-update from Settings (npm global reinstall + self-healing restart)

## Screenshots

Desktop (1920x1080): session list, chat stream with tool cards, right rail with tasks, notes and stats.

<img src="docs/screenshots/en/desktop-session.png" alt="Desktop: session list, chat stream with tool cards and the right rail" width="880">

File tree with read-only preview in the right rail:

<img src="docs/screenshots/en/desktop-files.png" alt="Desktop: file tree and file preview in the right rail" width="880">

Mobile (390x844): session view, session drawer, tasks and notes panel:

<img src="docs/screenshots/en/mobile-session.png" alt="Mobile: session view" width="290">
<img src="docs/screenshots/en/mobile-sessions.png" alt="Mobile: session drawer" width="290">
<img src="docs/screenshots/en/mobile-panel.png" alt="Mobile: tasks and notes panel" width="290">

Permission prompt: allow once, allow always, deny or deny with feedback; the turn stays blocked until it is answered.

<img src="docs/screenshots/en/permission-card.png" alt="Mobile: permission prompt card" width="290">

The same screens with the Chinese UI are in [README.zh-CN.md](README.zh-CN.md).

## Development

```bash
npm test                          # run all workspace tests at the root (vitest)
cd web && npm run dev             # frontend dev server (Vite HMR)
cd server && npm run dev          # build server only, then start
cd web && npm run build           # tsc -b typecheck + vite build
cd web && npm run lint            # oxlint
cd web && npm run scan:cn         # hardcoded-Chinese scan
```

- Tests: server and web each ship vitest suites (`server/test`, `web/tests`); `npm test` at the root runs both
- Type checking: the web build gates on `tsc -b`; the server bundles with esbuild
- Run `npm test` and the web `tsc -b` before submitting changes
