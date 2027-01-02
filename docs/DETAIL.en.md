### What the plugin does

**dsh-scratch-workspace** gives every new DeepSeek Harness (DSH) session its own working directory and cleans up empty abandoned folders:

- **Session directory**: in an isolating workspace (or the default workspace) each new session works in its own `session-<id>` subfolder. Under DSH's default `workspace-write` permission preset the DSH sandbox confines writes to the session working directory, so that subfolder is also the write boundary: parent workspace files stay readable but not writable. Under full access (`danger-full-access`) only the working directory changes.
- **Sidebar grouping**: sessions stay grouped under their workspace.
- **Compatibility layer**: on DSH 0.4 the Workspace main directory comes from its immutable environment record; session creation uses the public `cwd` branch and then attaches by id with `workspace.attachSession()`, never overriding the environment or Workspace path. Adaptation and verification target is DSH desktop 0.4.0-rc.2. Legacy 0.2+ `candidateMatches` and 0.1 `sessionPath` fallbacks remain unsupported and untested. The 0.4.0-rc.2 session environment panel reads the creation folder from the session-list snapshot: the client watches the list for any title change (auto-title, manual rename and repeated renames without relying on folder-name patterns), performs one reconciliation pull at startup, refreshes through the DSH session service after title changes and schedules a delayed follow-up pull to cover the rename race window; HTTP/HTTPS browser deployments also receive `session-renamed` over SSE at `/scratch-workspace/events`. The desktop shell loads the UI from `dsh-app://` and does not bridge EventSource, so it uses the list-watch path to obtain the real new folder.

---

### Disk cleanup

1. **On delete/archive**: only the session's **empty** `session-…` folder strictly inside an isolating workspace is removed; a workspace root never is.
2. **Periodically**: 10 s after start, then every 30 minutes, empty folders older than a 5-minute grace period are removed.
3. **Orphan folders with files**: logged after 24 hours, **never deleted**.
4. **Rename leftovers**: merged without overwriting; clashing names are kept as `.conflict-<timestamp>`.
5. **Manual**: `/scratch gc` or the `gc` action of the `session_isolation` tool.

---

### Switches and configuration

- `/scratch enable` / `/scratch disable` toggle the current workspace. The default workspace is turned off with a `.dsh-isolate-off` marker.
- The `session_isolation` tool only changes registered workspaces and never creates directories.
- Config `renameByTitle` (default `true`) renames the folder to `session-<title>-<id>` once the session is titled; set it to `false` in the profile's `cordis.patch.yml` to keep stable paths.

---

### Known limitations

- Relies on several DSH internal/semi-public structures (environment records, registry lifecycle methods, the `sessionController.create` `cwd` branch, `webServer.exact`). DSH 0.4 no longer redirects environment/Workspace paths, but a major upgrade may still break compatibility.
- The settings page and commands distinguish marker-written, effective-awaiting-verification, and enabled+verified states. Only a real isolated Session creation with a confirmed cwd marks a root verified; writing a marker alone is never presented as effective.
- DSH's file sandbox is a policy check, not a kernel boundary; an approved escalation lets one call write outside the directory.
