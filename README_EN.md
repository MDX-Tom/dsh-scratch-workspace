<h1 align="center">📦 dsh-scratch-workspace</h1>

<p align="center">
  Per-session working directories and empty-folder cleanup for DeepSeek Harness (DSH)
</p>

<p align="center">
  <img alt="DSH Plugin" src="https://img.shields.io/badge/DSH-Plugin-4c6ef5?style=flat-square" />
  <img alt="Node.js 22+" src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=node.js&logoColor=white" />
  <img alt="Cordis" src="https://img.shields.io/badge/Cordis-Ready-blueviolet?style=flat-square" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-yellow?style=flat-square" /></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

> [!IMPORTANT]
> **Every new session in an isolating workspace gets its own `session-<id>` working directory, so parallel sessions stop overwriting each other's files. Sessions still group under their workspace in the sidebar, and empty abandoned folders are cleaned up automatically.**
>
> Under DSH's default `workspace-write` permission preset that directory is also the session's write boundary — see [Relationship to the DSH sandbox](#relationship-to-the-dsh-sandbox).

---

## Why This Plugin Exists

When several sessions run at once, or when you ask quick questions in the default workspace, three problems show up:

1. **Files overwrite each other**: every session in a workspace shares one working directory.
2. **Old patches break on upgrade**: earlier approaches (e.g. `dsh-session-isolation`) relied on the DSH 0.1.x internal `sessionPath` and fail on 0.2.x.
3. **Folders pile up**: every ad-hoc session leaves a directory behind.

| | Native DSH | Earlier patch (`dsh-session-isolation`) | dsh-scratch-workspace |
| :--- | :--- | :--- | :--- |
| **Session directory** | Shared per workspace | Own `session-<id>` folder | **Own `session-<id>` folder; the write boundary under `workspace-write`** |
| **DSH compatibility** | — | Needs 0.1.x `sessionPath` | **Adaptation and verification target is DSH desktop 0.4.0-rc.2 (environment model); legacy `candidateMatches` / `sessionPath` fallbacks remain but are unsupported and not regression-tested** |
| **Sidebar** | — | Can fall back to "ungrouped" | **Sessions stay under their workspace** |
| **Disk cleanup** | None | None | **Empty folders reclaimed on delete/archive and periodically; folders with files are never deleted** |
| **Default workspace** | Shared | Needs a manual `.dsh-isolate` | **Isolated automatically; `/scratch disable` turns it off** |

---

## Relationship to the DSH Sandbox

The plugin does **not** intercept file access itself; it changes the session's **working directory**. Whether writes are actually confined is decided by DSH's own sandbox. The following is based on `@deepseek-ai/dsh-fs-sandbox`, `@deepseek-ai/dsh-sandbox-policy` and the `@deepseek-ai/dsh-base` composition shipped with DSH desktop 0.4.0-rc.2:

- The default composition loads `dsh-sandbox-policy` (default mode `workspace-write`, overridable with `DSH_PERMISSION_MODE`), `dsh-fs-sandbox` for file tools and `dsh-bash-sandbox` (Seatbelt on macOS).
- The sandbox "workspace root" **is the session working directory** reported by the working-directory service; it moves when the directory moves.

| Permission mode | Writes allowed | Reads | Effect of this plugin |
| :--- | :--- | :--- | :--- |
| `workspace-write` (default) | Session working directory, platform temp (`/tmp`, `os.tmpdir()`), explicitly granted extra roots | Unrestricted | **The subfolder is the write boundary**: parent workspace files are readable, not writable; denials surface as `FS_SANDBOX_DENIED` with an escalation hint |
| `read-only` | None | Unrestricted | Only the working directory changes |
| `danger-full-access` | Unrestricted | Unrestricted | **Only the working directory changes**; no write isolation |

> [!NOTE]
> DSH documents the file sandbox as "a policy check by trusted code on model-controlled paths, not a kernel boundary"; kernel-level process isolation belongs to the bash sandbox. An approved escalation lets a single call write outside the directory.

---

## How It Works

1. **Session directory**: a `session-<shortId>` folder is created for each new session in an isolating workspace. On DSH 0.4 the hook creates the Session through the public `cwd` branch (`sessionController.create({ cwd, sessionId, ... })`, no `workspaceId`) and then calls `workspace.attachSession(sessionId)` to attach it to the Workspace by id. It never overrides `environments.mainDirectory()`, redirects Workspace paths or rewrites the durable environment record. A blank-session reuse that hits a directory conflict mints a fresh session id.
2. **Registry adapter**: DSH 0.4 accounts sessions by id rather than by directory; `archiveSession`, `archiveAllSessions` and `deleteSession` are wrapped to reclaim empty session folders. Legacy `candidateMatches` (0.2–0.3) and `sessionPath` / `rememberSessionPath` (0.1) fallbacks remain.
3. **Cleanup**:
   - **On delete/archive**: only that session's **empty** `session-…` folder strictly inside an isolating workspace is removed. A workspace root is never removed.
   - **Periodically** (10 s after start, then every 30 min): empty folders older than a 5-minute grace period are removed; orphan folders with files (older than 24 h) are only logged, **never deleted**.
   - **Rename leftovers**: if a tool re-creates the old path after a title rename, its contents are merged into the new folder. Clashing names are kept side by side as `.conflict-<timestamp>`; nothing is overwritten or dropped, and the old folder is removed only once empty.
4. **Ownership guard**: each session folder has exactly one owner session in memory; renames, path rewrites, GC and archive cleanup check ownership first.
5. **DSH compatibility**: reads the main directory from the immutable environment record `workspaceRegistry.environments.get(defaultEnvironmentId).resources[0].path` with `mainDirectory()` fallback (0.4 removed `Workspace.path`), uses `ctx[Symbol.for('cordis.root')]`, records `workspace-root/change` (or `working-directory/change` on older hosts) and recovers legacy session directories. On DSH 0.4.0-rc.2 the session environment panel reads the creation directory from the client session-list snapshot. The client watches that list for any title change (auto-title, manual rename and repeated renames), performs a one-time reconciliation pull at startup, refreshes after title changes and schedules a delayed follow-up pull to cover the rename race window; HTTP/HTTPS browser deployments also receive a `session-renamed` Server-Sent Event at `/scratch-workspace/events`. The list projection then resolves the real renamed folder instead of marking it unavailable. The desktop shell loads the UI from `dsh-app://` and does not bridge EventSource, so it relies on the list-store watch path, which does not depend on folder-name patterns.
6. **Truthful state**: the settings page and commands distinguish "marker written", "effective (awaiting new-session verification)" and "enabled + verified". A root is marked verified only when the plugin hooks are ready, the root is scanned, and a real isolated Session creation is confirmed through `workingDirectory.get`/header cwd. Slash commands no longer report success based on the disk marker alone.

> [!WARNING]
> **Known limitation**: the plugin relies on several DSH internal/semi-public structures (`workspaceRegistry.environments`, registry lifecycle methods, the `sessionController.create` `cwd` branch, `webServer.exact`, etc.). DSH 0.4 no longer overrides environment/Workspace paths, but the implementation may still need work after a major DSH release. The legacy 0.1–0.3 fallback paths remain unsupported and untested. `scan()` uses a redirect generation guard and rescans when the window ends; if external host code mutates the registry without a visible `domain/changed`, state may wait for the next scan/refresh.

---

## Installation

```bash
dsh plugin add dsh-scratch-workspace
# or
pnpm add dsh-scratch-workspace
# or from Git
dsh plugin --profile desktop add https://github.com/MDX-Tom/dsh-scratch-workspace.git
```

Local development link:

```bash
cd ~/.dsh/profiles/desktop
pnpm add "link:/path/to/dsh-scratch-workspace"
# Add "dsh-scratch-workspace" to dsh.profile.bundles in package.json, then restart DSH.
```

### Configuration

In the profile's `cordis.patch.yml`:

```yaml
- id: scratch-workspace
  name: dsh-scratch-workspace
  config:
    renameByTitle: false   # default true: rename the folder to session-<title>-<id> once titled
```

> [!TIP]
> Title renames move the directory of a **running** session (the plugin re-points the working directory and merges late writes). Turn it off if your workflow depends on stable absolute paths.

---

## Usage

- **Slash commands** (`/scratch`, alias `/isolate`), also in blank new chats:
  - `/scratch` alone opens a picker (status, toggle the *current* workspace, GC). Without a recognizable workspace it lists all workspaces instead of guessing.
  - `/scratch status` · `/scratch enable` (writes `.dsh-isolate`; the directory must exist) · `/scratch disable` (writes `.dsh-isolate-off` for the default workspace) · `/scratch gc`
- **Marker files**: `.dsh-isolate` turns isolation on for a directory; the default workspace is isolated unless it contains `.dsh-isolate-off`.
- **Agent tool `session_isolation`**: `status`, `list`, `enable`, `disable`, `gc`. `enable`/`disable` only accept registered workspace directories and never create directories; relative paths resolve against the calling session's directory.
- **Settings → Plugins → 工作区隔离与清理**: the row configuration page (DSH 0.4's `plugins.row.config` entry) with per-workspace toggles and manual GC (refreshes when the window regains focus; no polling).

## Testing

```bash
cd dsh-scratch-workspace
npm test
```

See [CHANGELOG.md](CHANGELOG.md) for release notes.

## License

[MIT](LICENSE)
