/**
 * dsh-scratch-workspace — Ephemeral Scratch Workspace & Session Isolation for DeepSeek Harness (DSH).
 *
 * Provides:
 * 1. Per-session working directory (session-<id>) within isolating Workspaces.
 *    Under DSH's default `workspace-write` permission preset that directory is
 *    also the session's write boundary, because DSH's file and shell sandboxes
 *    confine writes to the session working directory.
 * 2. A compatibility layer for DSH 0.4 host internals (environment directories,
 *    session lifecycle by id) with 0.1.x–0.3.x fallbacks retained but not
 *    regression-tested. Targets DSH desktop 0.4.0-rc.2.
 * 3. Sidebar grouping of session directories under their parent Workspace.
 * 4. Lifecycle GC that removes *empty* abandoned session directories.
 *
 * Config (cordis.patch.yml):
 * - `renameByTitle` (default `true`): rename a session directory to
 *   `session-<title>-<id>` once the session gets a meaningful title.
 * @module dsh-scratch-workspace
 */

import { createIsolationState } from './lib/state.js'
import {
  isolatedSessionsApi,
  patchFs,
  patchRegistry,
  patchSessionCreate,
  patchWorkingDirectory,
  renameSessionDirToTitle,
} from './lib/patch.js'
import { isMeaningfulTitle } from './lib/isolate.js'
import { setupAutoGc } from './lib/gc.js'
import { registerIsolationTool } from './lib/tool.js'
import { registerCommands } from './lib/command.js'
import { registerWebRoutes } from './lib/web.js'
import { serviceOf } from './lib/host.js'
import { createEventHub } from './lib/events.js'

export const name = 'dsh-scratch-workspace'

export const inject = ['sessionController', 'workspaceRegistry', 'tools', 'commands', 'sessions', 'workingDirectory', 'fs']

async function apply(ctx, config = {}) {
  const renameByTitle = config?.renameByTitle !== false
  const iso = createIsolationState(ctx)
  const events = createEventHub()
  const notifyRenamed = (renamed) => {
    if (!renamed?.to) return
    events.emit({ type: 'session-renamed', ...renamed })
  }

  // Every patch registers its disposer the moment it is installed, and the
  // cleanup effect exists before the first patch: a failure anywhere in this
  // function can therefore never leave a host service patched.
  const disposers = []
  let disposed = false
  const cleanup = () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose?.()
      } catch (error) {
        ctx.logger?.warn?.(`dsh-scratch-workspace: cleanup step failed: ${error?.message ?? error}`)
      }
    }
    iso.clear()
  }
  ctx.effect(() => cleanup, 'dsh-scratch-workspace.patches')
  const track = (dispose) => {
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }

  try {
    track(patchRegistry(serviceOf(ctx, 'workspaceRegistry'), iso))
    track(patchSessionCreate(ctx, iso, { renameByTitle, onRenamed: notifyRenamed }))
    track(patchWorkingDirectory(ctx, iso))
    track(patchFs(ctx, iso))

    const api = isolatedSessionsApi(ctx, iso)
    track(ctx.provide('isolatedSessions', api))
    track(ctx.provide('scratchWorkspace', api))

    track(registerIsolationTool(ctx, iso, api))
    track(registerCommands(ctx, iso, api))
    track(setupAutoGc(ctx, iso))

    await iso.scan()
    track(ctx.on('domain/changed', (change) => {
      if (change?.domain !== 'workspace') return
      void iso.scan().catch(() => {})
    }))

    if (renameByTitle) {
      track(ctx.on('session/event', (session, event) => {
        if (event?.type !== 'session/title') return
        const title = event?.data?.title
        if (!isMeaningfulTitle(title)) return
        const sessionId = session?.id
        if (!sessionId) return
        const reg = serviceOf(ctx, 'workspaceRegistry')
        renameSessionDirToTitle(sessionId, title, iso, reg, ctx, session)
          .then(notifyRenamed)
          .catch((error) => {
            ctx.logger?.warn?.(`dsh-scratch-workspace: title rename failed for ${sessionId}: ${error?.message ?? error}`)
          })
      }))
    }

    // The web server is optional. Routes live exactly as long as the service:
    // when it is replaced, the old routes go with it and the new one gets fresh ones.
    const initialWs = serviceOf(ctx, 'webServer')
    if (initialWs) {
      track(registerWebRoutes(ctx, initialWs, iso, api, events))
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (innerCtx) => {
        const ws = serviceOf(innerCtx, 'webServer')
        if (!ws) return
        const off = registerWebRoutes(ctx, ws, iso, api, events)
        if (typeof innerCtx.effect === 'function') innerCtx.effect(() => off)
        else track(off)
      })
    }
  } catch (error) {
    cleanup()
    throw error
  }

  const count = iso.roots().length
  ctx.logger?.info?.(
    `dsh-scratch-workspace ready: ${count} isolating director${count === 1 ? 'y' : 'ies'}${renameByTitle ? '' : ' (title renames off)'}`,
  )
}

apply.inject = inject

export default apply
