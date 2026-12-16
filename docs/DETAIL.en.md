### What the plugin does

**dsh-scratch-workspace** gives every new DeepSeek Harness (DSH) session its own working directory and cleans up empty abandoned folders:

- **Session directory**: in an isolating workspace (or the default workspace) each new session works in its own `session-<id>` subfolder. Under DSH's default `workspace-write` permission preset the DSH sandbox confines writes to the session working directory, so that subfolder is also the write boundary: parent workspace files stay readable but not writable. Under full access (`danger-full-access`) only the working directory changes.
- **Sidebar grouping**: sessions stay grouped under their workspace.
- **Compatibility layer**: adapts DSH 0.2+ `candidateMatches` and 0.1 `sessionPath`, and handles blank-session directory conflicts. Developed and used on DSH desktop 0.3.0-rc.1.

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

- Relies on several DSH internals; while a session is created the Workspace entity's `path` is redirected for a moment (serialized per workspace, verified afterwards).
- DSH's file sandbox is a policy check, not a kernel boundary; an approved escalation lets one call write outside the directory.
