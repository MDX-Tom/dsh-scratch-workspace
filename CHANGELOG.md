# Changelog

All notable changes to **dsh-scratch-workspace** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.4.1] - 2027-01-02

### Fixed — DSH 0.4.0-rc.2 compatibility
- DSH 0.4.0-rc.2's session environment panel reads the session's creation directory from the client session-list snapshot and marks missing folders as unavailable. After a title-based directory rename, the earlier `api-session/added` snapshot kept the old path until a full list refresh.
- Rename completion now returns the old and new directories and broadcasts a `session-renamed` Server-Sent Event on `/scratch-workspace/events` for HTTP/HTTPS browser deployments. A no-op rename emits no duplicate event.
- The client also observes the DSH session-list store directly for **any** session title change (first auto-title, subsequent manual renames and repeated renames included) and asks the DSH client session service to refresh the list, with a delayed follow-up pull to cover a rename that finishes slightly after the first pull. A one-time reconciliation pull at client startup recovers sessions renamed before the client was loaded. This path does not depend on EventSource or directory-name patterns, so it works in the Electron desktop shell, which bridges `fetch` over IPC but loads the UI from `dsh-app://` and does not bridge EventSource. After the list refresh the host projection returns the real renamed directory, so the session environment panel no longer reports an existing folder as unavailable.
- The SSE route is owner-only and GET-only, sends `retry: 5000` and cleans up subscribers on disconnect or plugin disposal.
- Adapted and verified against DSH desktop `0.4.0-rc.2`; declared `engines.dsh: ^0.4.0-rc.2`. Added regression tests for rename events, SSE framing/authorization, desktop `file://` list-store detection/refresh and web SSE refresh.

## [0.4.0] - 2026-12-28

### Changed — DSH 0.4 compatibility
- Read Workspace directories from the immutable environment record (`environments.get(defaultEnvironmentId).resources[0].path`, falling back to `mainDirectory()`); `Workspace.path` no longer exists in DSH 0.4. Scanning, slash commands, the `session_isolation` tool, HTTP snapshots and the popup picker now resolve paths from the environment model (with legacy `path` fallbacks kept only for old hosts/fixtures).
- Session creation on DSH 0.4 uses the public `cwd` branch (`sessionController.create({ cwd, sessionId, ... })`, no `workspaceId`) and then attaches the created Session to its Workspace by id with `workspace.attachSession()`. This avoids the previous process-wide `mainDirectory` override: environment records, Workspace feed/baseline paths, concurrent toggles and unrelated host readers never observe a session directory as the Workspace root. The legacy 0.3 entity `path`/`record` redirect remains only as a fallback for hosts without an environment store.
- Registry cleanup hooks now cover DSH 0.4's `archiveSession`, `archiveAllSessions` and `deleteSession` methods (instance and prototype), while keeping the legacy membership-index adapters inert on 0.4.
- `workingDirectory.set` forwards the fourth `host` argument (execution host selection) and drops an old isolated-path mapping when the Host explicitly moves the Session elsewhere.
- Scans carry a redirect generation; an overlapping redirect window invalidates the snapshot, and `endRedirect()` schedules an authoritative rescan. Roots therefore never come from a transiently redirected directory.
- Isolation state is now structured as `markerWritten` / `effective` / `verified` plus `hookReady`. A root is marked verified only after a real isolated Session creation is confirmed through `workingDirectory.get` or the header cwd and the Workspace attachment. Setup commands/tool/settings/popup wording distinguishes marker-written, effective-awaiting-verification and verified states; slash commands no longer report success from the disk marker alone.
- `web.js` snapshots report effective/verified state, exclude archived Sessions from `sessionCount`, and HTTP toggle responses include the target's truthful state fields.
- Former isolating roots stay remembered while they still own tracked session directories after the user edits a Workspace environment, so title renames and empty-directory cleanup keep working and GC includes those roots until their last tracked Session is gone.
- Settings page registers into the DSH 0.4 `plugins.row.config` slot under `dsh-scratch-workspace#scratch-workspace`; the removed `settings.plugins.tab` slot is no longer used.
- Declared `engines.dsh: ^0.4.0-rc.1`.
- Added DSH 0.4 regression tests for environment directory resolution, cwd-based isolated session creation with Workspace attach and feed-path safety, concurrent toggle during create, redirect-generation scans, retired-root ownership/cleanup, lifecycle cleanup and execution-host forwarding.

## [0.3.0] - 2026-12-16

### Fixed — data safety
- GC no longer loses files when it merges a pre-rename leftover (`session-<id>`) into its titled folder. Entries are merged recursively, clashing names are kept as `.conflict-<timestamp>`, nothing is overwritten, and the leftover is removed only once it is empty (non-recursive `rmdir`). The post-rename guard uses the same lossless merge.
- Deleting or archiving a session whose working directory is the workspace root no longer removes that (empty) root. A root is never bound to a session, and only `session-…` folders strictly inside an isolating workspace are reclaimed.
- `removeSessionDir` only removes empty folders (system junk files aside); every deletion path goes through it.
- GC only merges pre-rename leftovers of known sessions, only removes legacy symlinks that point back into the same root, and session folder names must use lowercase hex ids, so a user's own `session-20261216`-style folders are left alone.

### Fixed — correctness
- A failure during plugin startup can no longer leave host services patched: every patch registers its disposer immediately.
- Title renames are serialized per session (the title event and the controller hook no longer race), errors are logged instead of becoming unhandled rejections, and the "already renamed" check compares the exact target name.
- The default workspace can now really be turned off: `/scratch disable`, the tool and the settings page write a `.dsh-isolate-off` marker. Commands report the actual resulting state.
- `session_isolation` reports the default workspace's automatic isolation correctly, resolves relative paths against the calling session (not the host process), only changes registered workspace directories and never creates directories.
- The tool and web routes receive the isolation API directly instead of reading `ctx.isolatedSessions`.
- `ApiSessionCwdConflict` is recognised by class/fields instead of message text; a failed fallback create cleans up its folder too.
- Web routes: non-JSON posts are refused (415), unknown workspaces return 404, invalid JSON 400; hosts that pass no peer only accept loopback callers. The open-in-app interceptor no longer reads the body of a request the host is about to refuse and answers oversized bodies with 413.
- The popup picker no longer falls back to the first workspace when the current one is unknown, and failures are shown as error feedback.

### Changed
- New config option `renameByTitle` (default `true`) to keep stable directory names.
- List projection copies items instead of mutating host objects and reads each root at most once per call.
- Workspace scans are coalesced instead of running twice per request.
- The settings page refreshes on window focus instead of polling every 5 seconds.
- Documentation describes the actual GC behaviour and how write isolation depends on DSH's `workspace-write` sandbox; added `README_EN.md`, `docs/DETAIL.en.md`, this changelog and CI.

## [0.2.2] - 2026-12-16
### Fixed
- `/scratch` and `/isolate` work in blank new conversations, with a popup picker and Hero feedback overlay.

## [0.2.1] - 2026-12-13
### Fixed
- Forward the authenticated peer to the open-in-app route.

## [0.2.0] - 2026-12-13
### Fixed
- Load on DSH 0.3 (Cordis 4 root context) and recover sessions whose directory events DSH 0.3 no longer reads.
- Never delete a session directory that still holds files during GC.

## [0.1.5] - 2026-12-09
### Fixed
- A subagent title rename no longer hijacks the parent session directory.

## [0.1.4] - 2026-11-09
### Fixed
- Resolve renamed session directories for open-in-app; update `sessionController` list/open projections.

## [0.1.0 – 0.1.3] - 2026-11-06
- Initial implementation: per-session directories, registry compatibility, slash commands, archive cleanup and title-based renames.

[Unreleased]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.3.0...HEAD
[0.4.0]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.1.5...v0.2.0
[0.1.5]: https://github.com/MDX-Tom/dsh-scratch-workspace/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/MDX-Tom/dsh-scratch-workspace/releases/tag/v0.1.4
