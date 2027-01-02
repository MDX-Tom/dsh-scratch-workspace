/**
 * Compatibility patches for DeepSeek Harness (DSH):
 * 1. Wraps Workspace registry's session-path index for permanent multi-version
 *    compatibility (supporting both candidateMatches in 0.2.x+ and sessionPath in 0.1.x).
 * 2. Wraps sessionController.create to allocate per-session sandbox subfolders
 *    while avoiding ApiSessionCwdConflict when reusing existing blank sessions.
 * 3. Hooks session deletion for immediate disk cleanliness.
 * 4. Wraps the working-directory service so tools never receive a directory that
 *    belongs to another session or no longer exists. A subagent keeps inheriting
 *    its parent's directory, but it can no longer rename, rewrite or delete it.
 *
 * Every directory operation is guarded by ownership: a session may only adopt,
 * rename, rewrite or delete a directory that it owns (or that nobody owns and
 * whose name carries its own short id). This is what keeps one session's title
 * rename from moving another session's directory.
 *
 * Host compatibility: DSH 0.3 removed `ctx.root` (Cordis 4) and records a
 * Session's directory with `workspace-root/change`, which readers on 0.3 honour
 * while they ignore the older `working-directory/change`. See ./host.js.
 * @module dsh-scratch-workspace/lib/patch
 */

import { mkdir, readdir, rename, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, join, resolve } from 'node:path'
import {
  allocateSessionDir,
  isIsolated as isIsolatedOnDisk,
  isMeaningfulTitle,
  sanitizeTitleForPath,
  SESSION_DIR_PATTERN,
  SESSION_DIR_PREFIX,
  setIsolated,
  shortIdOfDirName,
} from './isolate.js'
import { cleanOrphans, isDirectoryEmpty, mergeDirectoryInto, removeSessionDir, shortSessionId } from './gc.js'
import { appendCwd, lastRecordedCwd, serviceOf, workspaceDirectoryOf } from './host.js'

/** The registry-internal host property. */
const HOST_PROPERTY = 'host'

/**
 * Whether an error is the host's ApiSessionCwdConflict, recognised by its class
 * name or by the fields the class carries, never by its message text.
 */
function isCwdConflict(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'ApiSessionCwdConflict' || error.constructor?.name === 'ApiSessionCwdConflict') return true
  if (error.code === 'session/conflict') return true
  return typeof error.sessionId === 'string' && typeof error.requestedCwd === 'string' && 'existingCwd' in error
}

/** Directory listing with an optional per-call memo, so batch resolution reads each root once. */
async function listDir(root, cache) {
  if (cache instanceof Map && cache.has(root)) return cache.get(root)
  const pending = readdir(root, { withFileTypes: true }).catch(() => null)
  if (cache instanceof Map) cache.set(root, pending)
  return await pending
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

/** Run one probe without letting a host quirk break the caller. */
function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

async function isDirectory(path) {
  if (typeof path !== 'string' || path === '') return false
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function pathExists(path) {
  if (typeof path !== 'string' || path === '') return false
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function ensureDirectory(path) {
  if (typeof path !== 'string' || path === '') return false
  try {
    await mkdir(path, { recursive: true })
    return true
  } catch {
    return false
  }
}

/** The session that owns one directory, when the isolation state tracks it. */
function ownerSessionOf(iso, path) {
  return safe(() => iso?.ownerSessionOf?.(path))
}

/**
 * Whether one directory already belongs to a different session.
 * @param iso - isolation state (older states without an owner index are supported).
 * @param path - directory to test.
 * @param sessionId - the session asking.
 */
function claimedByOther(iso, path, sessionId) {
  if (typeof path !== 'string' || path === '') return false
  const owner = ownerSessionOf(iso, path)
  if (owner !== undefined) return owner !== sessionId
  const ids = safe(() => iso?.sessionIds?.())
  if (Array.isArray(ids)) {
    for (const id of ids) {
      if (id === sessionId) continue
      if (safe(() => iso?.sessionPath?.(id)) === path) return true
    }
  }
  return false
}

/** Every other session id that could own a directory: tracked, ancestors, and live. */
function otherSessionIds(sessionId, { iso, ctx, sessionObj } = {}) {
  const ids = new Set()
  const tracked = safe(() => iso?.sessionIds?.())
  if (Array.isArray(tracked)) {
    for (const id of tracked) if (typeof id === 'string' && id !== '' && id !== sessionId) ids.add(id)
  }
  const store = serviceOf(ctx, 'sessions')
  const seen = new Set()
  let parent = sessionObj?.header?.parentSession
  while (typeof parent === 'string' && parent !== '' && !seen.has(parent)) {
    seen.add(parent)
    if (parent !== sessionId) ids.add(parent)
    parent = safe(() => store?.get?.(parent))?.header?.parentSession
  }
  const live = safe(() => store?.list?.())
  if (Array.isArray(live)) {
    for (const session of live) {
      const id = session?.id ?? session?.header?.id
      if (typeof id === 'string' && id !== '' && id !== sessionId) ids.add(id)
    }
  }
  return ids
}

/**
 * Whether a directory name carries another known session's short id.
 * Catches an inherited or stale directory even when the isolation state has no
 * record for it (cold restart, first turn after an upgrade).
 */
function foreignByName(dir, sessionId, info = {}) {
  const short = shortIdOfDirName(basename(dir))
  if (short === undefined) return false
  if (short === shortSessionId(sessionId)) return false
  for (const id of otherSessionIds(sessionId, info)) {
    if (shortSessionId(id) === short) return true
  }
  return false
}

/** A reuse predicate that never hands out another session's directory. */
function reusePredicate(iso, sessionId) {
  return async (candidate) => {
    if (claimedByOther(iso, candidate, sessionId)) return false
    const short = shortIdOfDirName(basename(candidate))
    if (short !== undefined && short !== shortSessionId(sessionId)) return false
    return await isDirectoryEmpty(candidate).catch(() => false)
  }
}

/** Isolating roots that could hold one session's directory, nearest first. */
function rootsFor(iso, candidates = []) {
  const roots = []
  for (const candidate of candidates) {
    const owner = typeof candidate === 'string' ? safe(() => iso?.ownerOf?.(candidate)) : undefined
    if (typeof owner === 'string' && owner !== '' && !roots.includes(owner)) roots.push(owner)
  }
  for (const root of safe(() => iso?.roots?.()) ?? []) {
    if (typeof root === 'string' && root !== '' && !roots.includes(root)) roots.push(root)
  }
  return roots
}

/* ------------------------------------------------------------------ *
 * Directory resolution
 * ------------------------------------------------------------------ */

/**
 * Resolves a session directory path to its actual existing on-disk location,
 * reconciling title-based renames, cold restarts, and stale header cwds.
 *
 * A directory that belongs to another session is never adopted: the path is
 * returned as it is (so callers still see the truth) and nothing is recorded.
 * @param {string} [targetPath] - candidate or stale path
 * @param {object} [options]
 * @param {string} [options.sessionId] - session ID if known
 * @param {object} [options.iso] - isolation state
 * @param {object} [options.ctx] - Cordis context
 * @param {object} [options.sessionObj] - live session object if available
 * @param {object} [options.registry] - workspace registry if available
 * @returns {Promise<string>} real on-disk directory or fallback targetPath
 */
export async function resolveSessionDir(targetPath, { sessionId, iso, ctx, sessionObj, registry, dirCache } = {}) {
  const info = { iso, ctx, sessionObj, registry }
  const scoped = typeof sessionId === 'string' && sessionId !== ''

  // 1. An existing directory is valid; it is only bound to this session when it is free.
  if (await isDirectory(targetPath)) {
    if (scoped && !claimedByOther(iso, targetPath, sessionId)) iso?.recordSessionPath?.(sessionId, targetPath)
    return targetPath
  }

  // 2. Follow this session's own renames (never another session's).
  if (typeof targetPath === 'string' && targetPath !== '') {
    const rewritten = safe(() => iso?.rewritePath?.(targetPath, scoped ? sessionId : undefined))
    if (typeof rewritten === 'string' && rewritten !== '' && rewritten !== targetPath && await isDirectory(rewritten)) {
      // Without a session id this is pure path translation (open-in-app, reveal).
      if (!scoped) return rewritten
      if (!claimedByOther(iso, rewritten, sessionId) && !foreignByName(rewritten, sessionId, info)) {
        iso?.recordSessionPath?.(sessionId, rewritten)
        iso?.recordRename?.(targetPath, rewritten, sessionId)
        return rewritten
      }
    }
  }

  // 3. The isolation index already knows this session's directory.
  if (scoped) {
    const current = safe(() => iso?.sessionPath?.(sessionId))
    if (typeof current === 'string' && current !== '' && current !== targetPath
      && await isDirectory(current) && !claimedByOther(iso, current, sessionId)) {
      iso?.recordSessionPath?.(sessionId, current)
      if (typeof targetPath === 'string' && targetPath !== '') iso?.recordRename?.(targetPath, current, sessionId)
      return current
    }
  }

  // 4. If sessionId is not provided, try to find sessionId from ctx.sessions or ctx.sessionQuery
  let effectiveSessionId = scoped ? sessionId : undefined
  if (!effectiveSessionId && typeof targetPath === 'string' && targetPath !== '' && ctx) {
    const sessionsService = serviceOf(ctx, 'sessions')
    const live = safe(() => sessionsService?.list?.())
    if (Array.isArray(live)) {
      for (const s of live) {
        if (s?.header?.cwd === targetPath) {
          effectiveSessionId = s.id ?? s?.header?.id
          break
        }
      }
    }

    if (!effectiveSessionId) {
      const query = serviceOf(ctx, 'sessionQuery')
      if (typeof query?.listSessions === 'function') {
        try {
          const records = await query.listSessions()
          for (const r of records) {
            if (r?.header?.cwd === targetPath) {
              effectiveSessionId = r.header.id
              break
            }
          }
        } catch {}
      }
    }
  }

  const session = effectiveSessionId
    ? (sessionObj ?? safe(() => serviceOf(ctx, 'sessions')?.get?.(effectiveSessionId)))
    : undefined

  // 5. The live working directory counts only when it is this session's own directory.
  if (effectiveSessionId && ctx) {
    const wd = serviceOf(ctx, 'workingDirectory')
    if (session && typeof wd?.get === 'function') {
      try {
        const wdPath = wd.get(session)
        if (typeof wdPath === 'string' && wdPath !== '' && await isDirectory(wdPath)) {
          const owned = !claimedByOther(iso, wdPath, effectiveSessionId)
            && !foreignByName(wdPath, effectiveSessionId, { ...info, sessionObj: session })
          if (owned) {
            iso?.recordSessionPath?.(effectiveSessionId, wdPath)
            if (typeof targetPath === 'string' && targetPath !== '' && targetPath !== wdPath) {
              iso?.recordRename?.(targetPath, wdPath, effectiveSessionId)
            }
            return wdPath
          }
        }
      } catch {}
    }
  }

  // 5b. The directory this Session's own log records, in either event spelling.
  // This is how a session written before DSH 0.3 recovers the directory it used.
  if (effectiveSessionId && session) {
    const recorded = safe(() => lastRecordedCwd(session))
    if (typeof recorded === 'string' && recorded !== '' && recorded !== targetPath && await isDirectory(recorded)
      && !claimedByOther(iso, recorded, effectiveSessionId)
      && !foreignByName(recorded, effectiveSessionId, { ...info, sessionObj: session })) {
      iso?.recordSessionPath?.(effectiveSessionId, recorded)
      if (typeof targetPath === 'string' && targetPath !== '' && targetPath !== recorded) {
        iso?.recordRename?.(targetPath, recorded, effectiveSessionId)
      }
      return recorded
    }
  }

  // 6. Last resort: look for this session's own directory on disk, by its short id only.
  if (effectiveSessionId) {
    const short = shortSessionId(effectiveSessionId)
    const roots = new Set(safe(() => iso?.roots?.()) ?? [])
    if (typeof targetPath === 'string' && targetPath !== '') {
      const parent = safe(() => iso?.ownerOf?.(targetPath))
      if (typeof parent === 'string' && parent !== '') roots.add(parent)
      else if (!(await pathExists(targetPath))) {
        const up = resolve(join(targetPath, '..'))
        if (up) roots.add(up)
      }
    }

    for (const root of roots) {
      const entries = await listDir(root, dirCache)
      if (!entries) continue
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (shortIdOfDirName(entry.name) !== short) continue
        const foundDir = resolve(join(root, entry.name))
        if (claimedByOther(iso, foundDir, effectiveSessionId)) continue
        iso?.recordSessionPath?.(effectiveSessionId, foundDir)
        if (typeof targetPath === 'string' && targetPath !== '' && targetPath !== foundDir) {
          iso?.recordRename?.(targetPath, foundDir, effectiveSessionId)
        }
        return foundDir
      }
    }
  }

  return targetPath
}

/**
 * Locate and remove a session's directory if it is empty.
 * Uses 3-tier lookup: in-memory iso state -> registry index -> isolating roots scan by shortId.
 *
 * Only a `session-…` directory strictly inside an isolating Workspace is ever
 * reclaimed: never a Workspace root, never a directory a session was pointed at
 * by hand, never a directory another session owns, and never one with content.
 * @param {string} sessionId
 * @param {object} iso
 * @param {object} [registry]
 */
export async function cleanEmptySessionDir(sessionId, iso, registry) {
  if (!sessionId) return
  let sessionDir = safe(() => iso?.sessionPath?.(sessionId))
  if (!sessionDir && typeof registry?.sessionPath === 'function') {
    sessionDir = safe(() => registry.sessionPath(sessionId))
  }
  const short = shortSessionId(sessionId)
  const candidateDirs = new Set()
  if (sessionDir) candidateDirs.add(sessionDir)

  if (short && typeof iso?.roots === 'function') {
    for (const root of iso.roots()) {
      try {
        const entries = await readdir(root, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          if (shortIdOfDirName(entry.name) === short) candidateDirs.add(join(root, entry.name))
        }
      } catch {}
    }
  }

  iso?.forgetSession?.(sessionId)

  for (const dir of candidateDirs) {
    if (claimedByOther(iso, dir, sessionId)) continue
    const root = safe(() => iso?.ownerOf?.(dir))
    if (typeof root !== 'string' || root === '' || root === dir) continue
    if (!SESSION_DIR_PATTERN.test(basename(dir))) continue
    if (await isDirectoryEmpty(dir).catch(() => false)) {
      await removeSessionDir(dir)
    }
  }
  iso?.pruneRetiredRoots?.()
}

/* ------------------------------------------------------------------ *
 * Workspace registry
 * ------------------------------------------------------------------ */

/**
 * Wrap the Workspace registry's session-path index so isolated sessions resolve
 * to the Workspace that owns their directory across all DSH versions.
 * @param registry - live workspaceRegistry service.
 * @param iso - shared isolation state.
 * @returns disposer restoring original functions.
 */
export function patchRegistry(registry, iso) {
  const target = entityHostOf(registry) ?? registry?.[HOST_PROPERTY]
  const disposers = []

  if (target !== null && typeof target === 'object') {
    const originalMatches = target.candidateMatches
    const originalPath = target.sessionPath
    const originalRemember = target.rememberSessionPath

    const ownerOf = path => safe(() => iso?.ownerOf?.(path))
    const mappedPath = path => (path === undefined ? undefined : (ownerOf(path) ?? path))

    // Legacy DSH (0.1.x–0.3.x): membership was indexed by the session's
    // directory. DSH 0.4 accounts sessions by id and owns no such index, so
    // these wrappers become inert compatibility code there.
    if (typeof originalMatches === 'function') {
      target.candidateMatches = function candidateMatches(id, path) {
        if (originalMatches.call(this, id, path)) return true

        // A session directory counts as a member of the Workspace that owns it,
        // including while a create redirect points the entity at one directory.
        const pathOwner = ownerOf(path)
        const sessionDir = safe(() => iso?.sessionPath?.(id))
        if (sessionDir !== undefined) {
          if (sessionDir === path) return true
          const sessionOwner = ownerOf(sessionDir)
          if (sessionOwner === path) return true
          if (pathOwner !== undefined && sessionOwner === pathOwner) return true
        }

        // If the registry keeps a private sessionPaths Map
        const stored = safe(() => registry?.sessionPaths?.get?.(id))
        if (stored !== undefined) {
          if (ownerOf(stored) === path) return true
          if (pathOwner !== undefined && (stored === pathOwner || ownerOf(stored) === pathOwner)) return true
        }

        return false
      }
    }

    if (typeof originalRemember === 'function') {
      target.rememberSessionPath = function rememberSessionPath(id, path) {
        // A header cwd that belongs to another session, or a Workspace root that
        // every session shares, is never bound to this one.
        if (!claimedByOther(iso, path, id) && ownerOf(path) !== path) iso?.recordSessionPath?.(id, path)
        originalRemember.call(this, id, mappedPath(path))
      }
    }

    if (typeof originalPath === 'function') {
      target.sessionPath = function sessionPath(id) {
        const raw = originalPath.call(this, id)
        return mappedPath(raw)
      }
    }

    disposers.push(() => {
      if (typeof originalMatches === 'function') target.candidateMatches = originalMatches
      if (typeof originalRemember === 'function') target.rememberSessionPath = originalRemember
      if (typeof originalPath === 'function') target.sessionPath = originalPath
    })
  }

  /**
   * Wrap one registry lifecycle method on both the service reference and its
   * prototype: a Cordis service reference can be a proxy whose own-property
   * writes never reach the instance the host calls.
   * @param method - public registry method name.
   * @param idsOf - which session ids to clean after the method settles.
   */
  const wrapLifecycle = (method, idsOf) => {
    const original = safe(() => registry?.[method])
    if (typeof original !== 'function') return
    const proto = safe(() => Object.getPrototypeOf(registry))
    const hadOwn = Object.prototype.hasOwnProperty.call(registry, method)
    const originalOwn = hadOwn ? registry[method] : undefined
    const protoHadOwn = proto !== null && proto !== undefined
      && Object.prototype.hasOwnProperty.call(proto, method)
    const originalProto = proto && proto !== Object.prototype && typeof proto[method] === 'function'
      ? proto[method]
      : undefined
    const impl = typeof originalOwn === 'function' ? originalOwn : originalProto ?? original
    const wrapped = async function (...args) {
      const result = await impl.apply(this, args)
      for (const id of idsOf(args, result)) {
        if (typeof id === 'string' && id !== '') {
          await cleanEmptySessionDir(id, iso, registry).catch(() => {})
        }
      }
      return result
    }
    try { registry[method] = wrapped } catch {}
    if (typeof originalProto === 'function') {
      try { proto[method] = wrapped } catch {}
    }
    disposers.push(() => {
      try {
        if (registry[method] === wrapped) {
          if (hadOwn) registry[method] = originalOwn
          else delete registry[method]
        }
      } catch {}
      if (typeof originalProto === 'function') {
        try {
          if (proto[method] === wrapped) {
            if (protoHadOwn) proto[method] = originalProto
            else delete proto[method]
          }
        } catch {}
      }
    })
  }

  // DSH 0.3+ puts archiving on the registry; 0.4 adds bulk archive and
  // permanent deletion. Cleanup follows every path that removes a session.
  wrapLifecycle('archiveSession', args => [args[0]])
  wrapLifecycle('archiveAllSessions', (_args, result) => Array.isArray(result) ? result : [])
  wrapLifecycle('deleteSession', (_args, result) => Array.isArray(result) ? result : [])

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose?.() } catch {}
    }
  }
}

/**
 * Discover the host object from registry entities or registry itself.
 */
function entityHostOf(registry) {
  const entities = registry?.entities
  if (entities === null || typeof entities?.values !== 'function') return undefined
  for (const entity of entities.values()) {
    const host = entity?.[HOST_PROPERTY]
    if (host !== null && typeof host === 'object') {
      if (typeof host.candidateMatches === 'function' || typeof host.sessionPath === 'function') {
        return host
      }
    }
  }
  return undefined
}

/* ------------------------------------------------------------------ *
 * Session creation
 * ------------------------------------------------------------------ */

/**
 * Wrap session creation so new sessions in isolating Workspaces get private subfolders,
 * while preventing ApiSessionCwdConflict if the UI attempts to reuse a blank session.
 *
 * DSH 0.4 creates the Session through the public `cwd` branch and then attaches
 * it to the Workspace by id; the environment store, Workspace feed and other
 * readers of the Workspace directory are never redirected. Earlier hosts keep
 * the legacy Workspace path redirect as a fallback.
 * @param ctx - Cordis context.
 * @param iso - shared isolation state.
 * @returns disposer restoring original controller functions.
 */
export function patchSessionCreate(ctx, iso, { renameByTitle = true, onRenamed } = {}) {
  const controller = () => serviceOf(ctx, 'sessionController')
  const registry = () => serviceOf(ctx, 'workspaceRegistry')

  const originalCreate = controller()?.create
  if (typeof originalCreate !== 'function') return () => {}
  iso.setCreateHookReady?.(true)

  /** One create at a time per Workspace. */
  const queues = new Map()
  function serialize(workspaceId, task) {
    const key = String(workspaceId)
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    const settled = next.then(() => {}, () => {})
    queues.set(key, settled)
    // Drop the queue entry once nothing else is waiting behind this create.
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return next
  }

  function redirect(workspaceId, sessionDir) {
    const workspace = registry()?.get?.(workspaceId)
    if (workspace === undefined) return undefined
    const privateRecord = Object.getOwnPropertyDescriptor(workspace, 'record')
    const previousPath = Object.getOwnPropertyDescriptor(workspace, 'path')
    const originalPathValue = safe(() => workspace.path)
    const originalRecordValue = safe(() => workspace.record)
    const slot = { value: originalRecordValue }
    iso.beginRedirect?.()

    Object.defineProperty(workspace, 'path', {
      configurable: true,
      enumerable: true,
      get: () => sessionDir,
    })
    Object.defineProperty(workspace, 'record', {
      configurable: true,
      enumerable: true,
      get: () => ({ ...slot.value, path: sessionDir }),
      set: (next) => { slot.value = next },
    })

    let restored = false
    return () => {
      if (restored) return
      restored = true
      iso.endRedirect?.()
      try {
        if (privateRecord === undefined || 'value' in privateRecord) {
          Object.defineProperty(workspace, 'record', {
            configurable: true,
            enumerable: true,
            writable: true,
            ...privateRecord,
            value: slot.value,
          })
        } else {
          Object.defineProperty(workspace, 'record', privateRecord)
        }
      } catch {}
      try {
        if (previousPath === undefined) delete workspace.path
        else Object.defineProperty(workspace, 'path', previousPath)
      } catch {}

      // Verify the entity is back to its original shape and repair a leak.
      const leakedPath = safe(() => workspace.path)
      const leakedRecord = safe(() => workspace.record)
      const pathOk = leakedPath === originalPathValue
      const recordOk = leakedRecord === undefined || leakedRecord?.path === originalRecordValue?.path
      if (!pathOk || !recordOk) {
        try {
          if (previousPath === undefined) delete workspace.path
          else Object.defineProperty(workspace, 'path', previousPath)
          Object.defineProperty(workspace, 'record', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: slot.value,
          })
          ctx.logger?.warn?.(
            'dsh-scratch-workspace: repaired a Workspace entity left redirected by a concurrent session create',
          )
        } catch {}
      }
    }
  }

  /** Remove a directory a failed create allocated, but only while it is empty and unowned. */
  async function discardDir(dir, sessionId) {
    if (typeof dir !== 'string' || dir === '') return
    if (claimedByOther(iso, dir, sessionId)) return
    if (ownerSessionOf(iso, dir) !== undefined) return
    if (!(await removeSessionDir(dir)) && await isDirectory(dir)) {
      ctx.logger?.warn?.(`dsh-scratch-workspace: kept non-empty session directory ${dir} after a failed create`)
    }
  }

  /**
   * Record the directory a freshly created session really works in. The header
   * keeps the allocated name, which the rename below replaces, so without this
   * event the session would resume in a directory that no longer exists.
   */
  function publishCreatedDir(sessionId, dir) {
    const sessionsService = serviceOf(ctx, 'sessions')
    const agentsService = serviceOf(ctx, 'agents')
    const session = safe(() => sessionsService?.get?.(sessionId)?.session)
      ?? safe(() => sessionsService?.get?.(sessionId))
      ?? safe(() => agentsService?.get?.(sessionId)?.session)
    if (!session) return
    const headerCwd = session?.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd === dir) return
    appendCwd(session, dir, serviceOf(ctx, 'workingDirectory'))
  }

  /**
   * Bind a created session to its directory. When the host minted a different
   * id than the one the directory was allocated for, the directory is renamed
   * to carry the real short id (when that name is free).
   * @returns the directory the session finally works in.
   */
  async function finalizeCreated(owner, created, dir) {
    if (!created?.sessionId) return dir
    let finalDir = dir
    const actualShort = shortSessionId(created.sessionId)
    if (shortIdOfDirName(basename(dir)) !== actualShort) {
      const correctDir = resolve(join(owner, `${SESSION_DIR_PREFIX}${actualShort}`))
      if (!(await pathExists(correctDir)) && !claimedByOther(iso, correctDir, created.sessionId)) {
        try {
          await rename(dir, correctDir)
          finalDir = correctDir
        } catch {}
      }
    }
    iso.recordSessionPath?.(created.sessionId, finalDir)
    publishCreatedDir(created.sessionId, finalDir)
    return finalDir
  }

  /**
   * Confirm that a freshly created Session really works in its isolated
   * directory, is attached to its Workspace, and that the plugin's owning root
   * is still active. Only then may the UI call the root "verified".
   */
  async function verifyIsolatedCreation(owner, workspace, created, finalDir) {
    if (!created?.sessionId || typeof finalDir !== 'string' || finalDir === '' || finalDir === owner) return false
    if (Array.isArray(workspace?.sessionIds) && !workspace.sessionIds.includes(created.sessionId)) return false
    if (typeof iso.ownerOf === 'function' && iso.ownerOf(finalDir) !== owner) return false
    const sessionsService = serviceOf(ctx, 'sessions')
    const agentsService = serviceOf(ctx, 'agents')
    const session = safe(() => sessionsService?.get?.(created.sessionId)?.session)
      ?? safe(() => sessionsService?.get?.(created.sessionId))
      ?? safe(() => agentsService?.get?.(created.sessionId)?.session)
    if (!session) return false
    const workingDirectory = safe(() => serviceOf(ctx, 'workingDirectory')?.get?.(session))
    const observed = typeof workingDirectory === 'string' && workingDirectory !== ''
      ? workingDirectory
      : safe(() => session.header?.cwd)
    if (observed !== finalDir) return false
    iso.markVerified?.(owner)
    return true
  }

  /** Whether this host models Workspace directories through environments (DSH 0.4+). */
  function usesEnvironmentWorkspaces(reg, workspace) {
    return typeof workspace?.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId !== ''
      && typeof workspace?.attachSession === 'function'
      && typeof reg?.environments?.get === 'function'
  }

  /**
   * Decide whether a named blank Session can be reused for this isolated
   * create. A Session owned by another Workspace, or one whose directory is
   * still the shared Workspace root, is never adopted.
   */
  async function reusableTargetSessionId(reg, request0, owner) {
    const targetSessionId = request0.sessionId
    if (targetSessionId === undefined) return undefined
    const owning = safe(() => reg?.resolveBySession?.(targetSessionId))
    if (owning !== undefined && String(owning.id) !== String(request0.workspaceId)) return undefined

    const sessions = serviceOf(ctx, 'sessions')
    const agents = serviceOf(ctx, 'agents')
    const liveSession = safe(() => sessions?.get?.(targetSessionId))
    const liveAgent = safe(() => agents?.get?.(targetSessionId))
    const existingCwd = liveSession?.header?.cwd
      ?? liveSession?.session?.header?.cwd
      ?? liveAgent?.session?.header?.cwd
      ?? liveAgent?.header?.cwd
    if (existingCwd !== undefined && existingCwd === owner) return undefined

    const query = serviceOf(ctx, 'sessionQuery')
    if (typeof query?.observeSession === 'function') {
      try {
        const obs = await query.observeSession(targetSessionId)
        if (obs?.header?.cwd !== undefined && obs.header.cwd === owner) return undefined
      } catch {}
    }
    return targetSessionId
  }

  /**
   * DSH 0.4 create path: create the Session through the public `cwd` branch so
   * no environment/Workspace directory is ever redirected or overridden, then
   * attach it to the Workspace by id. The durable environment record and every
   * Workspace feed/baseline reader keep pointing at the real Workspace root.
   */
  async function createInEnvironment(self, request0, owner, workspace, targetSessionId) {
    const {
      workspaceId: _workspaceId,
      cwd: _cwd,
      sessionId: _sessionId,
      ...baseRequest
    } = request0

    const attempt = async (sessionIdForDir) => {
      const dir = await allocateSessionDir(owner, sessionIdForDir, isDirectoryEmpty, {
        canReuse: reusePredicate(iso, sessionIdForDir),
      })
      let created
      try {
        created = await originalCreate.call(self, { ...baseRequest, cwd: dir, sessionId: sessionIdForDir })
      } catch (error) {
        // Clean up the folder this attempt allocated, never deleting files.
        await discardDir(dir, sessionIdForDir)
        throw error
      }
      if (!created?.sessionId) {
        await discardDir(dir, sessionIdForDir)
        throw new Error('dsh-scratch-workspace: session create returned no sessionId')
      }
      const finalDir = await finalizeCreated(owner, created, dir)
      try {
        await workspace.attachSession(created.sessionId)
      } catch (cause) {
        const error = new Error(
          `session "${created.sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(cause)}`,
          { cause },
        )
        error.name = 'RemoteError'
        error.code = 'session/workspace-attach-failed'
        error.details = { sessionId: created.sessionId, workspaceId: workspace.id }
        error.isDSHRemoteError = true
        ctx.logger?.warn?.(`dsh-scratch-workspace: ${error.message}`)
        throw error
      }
      await verifyIsolatedCreation(owner, workspace, created, finalDir)
      return created
    }

    const mintedId = targetSessionId ?? `session-${randomUUID()}`
    try {
      return await attempt(mintedId)
    } catch (error) {
      if (!isCwdConflict(error)) throw error
      // The named Session belongs to another directory: use a fresh identity.
      return await attempt(`session-${randomUUID()}`)
    }
  }

  async function createIsolated(self, request0) {
    await iso.settledRegistry?.()

    const owner = safe(() => iso.workspaceRoot?.(request0.workspaceId))
    if (owner === undefined) return await originalCreate.call(self, request0)
    const reg = registry()
    const workspace = safe(() => reg?.get?.(request0.workspaceId))
    const targetSessionId = await reusableTargetSessionId(reg, request0, owner)

    if (usesEnvironmentWorkspaces(reg, workspace)) {
      return await createInEnvironment(self, request0, owner, workspace, targetSessionId)
    }

    // Legacy path (pre-0.4 hosts): the shared Workspace entity still carries
    // the directory, so isolate by redirecting that entity for this create.
    const { sessionId: _omitted, ...withoutId } = request0
    const attempt = async (sessionIdForDir, request) => {
      const dir = await allocateSessionDir(owner, sessionIdForDir, isDirectoryEmpty, {
        canReuse: reusePredicate(iso, sessionIdForDir),
      })
      const restore = redirect(request0.workspaceId, dir)
      try {
        const created = await originalCreate.call(self, request)
        const finalDir = await finalizeCreated(owner, created, dir)
        const workspace = safe(() => registry()?.get?.(request0.workspaceId))
        if (workspace) await verifyIsolatedCreation(owner, workspace, created, finalDir)
        return created
      } catch (error) {
        await discardDir(dir, sessionIdForDir)
        throw error
      } finally {
        restore?.()
      }
    }

    const mintedId = targetSessionId ?? `session-${randomUUID()}`
    try {
      return await attempt(mintedId, targetSessionId === undefined ? withoutId : request0)
    } catch (error) {
      if (!isCwdConflict(error)) throw error
      return await attempt(`session-${randomUUID()}`, withoutId)
    }
  }

  controller().create = function create(request) {
    const request0 = request ?? {}
    const self = this
    if (request0.workspaceId === undefined) return originalCreate.call(self, request0)
    return serialize(request0.workspaceId, () => createIsolated(self, request0))
  }

  // Hook session title rename for automatic directory naming
  const originalRename = controller()?.rename
  if (typeof originalRename === 'function') {
    controller().rename = async function rename(req) {
      const res = await originalRename.call(this, req)
      if (renameByTitle && req?.sessionId && isMeaningfulTitle(req?.title)) {
        await renameSessionDirToTitle(req.sessionId, req.title, iso, registry(), ctx)
          .then((renamed) => {
            if (renamed?.to && typeof onRenamed === 'function') {
              try {
                onRenamed(renamed)
              } catch {}
            }
          })
          .catch((error) => {
            ctx.logger?.warn?.(`dsh-scratch-workspace: title rename failed for ${req.sessionId}: ${error?.message ?? error}`)
          })
      }
      return res
    }
  }

  // Hook session deletion for immediate disk cleanliness
  const originalDelete = controller()?.delete
  if (typeof originalDelete === 'function') {
    controller().delete = async function del(req) {
      const sessionId = req?.sessionId ?? (typeof req === 'string' ? req : undefined)
      try {
        return await originalDelete.call(this, req)
      } finally {
        if (sessionId) {
          await cleanEmptySessionDir(sessionId, iso, registry()).catch(() => {})
        }
      }
    }
  }

  /**
   * Project real on-disk session directories onto list items. Items are copied,
   * never mutated, and every root is read at most once per call.
   */
  const PROJECTED_ITEM = Symbol('dsh-scratch-projected-item')
  async function projectItems(items) {
    const dirCache = new Map()
    const reg = registry()
    const out = []
    for (const item of items) {
      if (!item?.sessionId || item[PROJECTED_ITEM] === true) {
        out.push(item)
        continue
      }
      const resolved = await resolveSessionDir(item.cwd, {
        sessionId: item.sessionId,
        iso,
        ctx,
        registry: reg,
        dirCache,
      })
      if (resolved && resolved !== item.cwd) {
        const projected = { ...item, cwd: resolved }
        Object.defineProperty(projected, PROJECTED_ITEM, { value: true })
        out.push(projected)
      } else {
        out.push(item)
      }
    }
    return out
  }

  // Hook sessionController.list to project real on-disk session paths to frontend useSessions
  const originalList = controller()?.list
  if (typeof originalList === 'function') {
    controller().list = async function list(request, signal) {
      const res = await originalList.call(this, request, signal)
      if (!Array.isArray(res?.items)) return res
      return { ...res, items: await projectItems(res.items) }
    }
  }

  // Also hook controller().listState.list if present
  const listState = controller()?.listState
  const originalStateList = listState?.list
  if (typeof originalStateList === 'function') {
    listState.list = async function list(signal) {
      const items = await originalStateList.call(this, signal)
      return Array.isArray(items) ? await projectItems(items) : items
    }
  }

  // Hook controller().openWorkspacePath to rewrite paths for file reveals/opens
  const originalOpenWorkspacePath = controller()?.openWorkspacePath
  if (typeof originalOpenWorkspacePath === 'function') {
    controller().openWorkspacePath = async function openWorkspacePath(request, signal) {
      if (request && typeof request.path === 'string') {
        const resolved = await resolveSessionDir(request.path, { iso, ctx, registry: registry() })
        if (resolved && resolved !== request.path) {
          request = { ...request, path: resolved }
        }
      }
      return await originalOpenWorkspacePath.call(this, request, signal)
    }
  }

  // Hook workspaceController.archiveSession for frontend archive actions
  const wsCtrl = serviceOf(ctx, 'workspaceController')
  const originalWsArchive = wsCtrl?.archiveSession
  if (typeof originalWsArchive === 'function') {
    wsCtrl.archiveSession = async function archiveSession(request) {
      const res = await originalWsArchive.call(this, request)
      if (request?.sessionId) {
        await cleanEmptySessionDir(request.sessionId, iso, registry())
      }
      return res
    }
  }

  return () => {
    controller().create = originalCreate
    if (typeof originalRename === 'function') controller().rename = originalRename
    if (typeof originalDelete === 'function') controller().delete = originalDelete
    if (typeof originalWsArchive === 'function') wsCtrl.archiveSession = originalWsArchive
    if (typeof originalList === 'function') controller().list = originalList
    if (typeof originalStateList === 'function' && controller()?.listState) {
      controller().listState.list = originalStateList
    }
    if (typeof originalOpenWorkspacePath === 'function') {
      controller().openWorkspacePath = originalOpenWorkspacePath
    }
    iso.setCreateHookReady?.(false)
  }
}

/* ------------------------------------------------------------------ *
 * Filesystem and working directory
 * ------------------------------------------------------------------ */

/**
 * Wrap ctx.fs.resolve so tool operations (write, edit, read, etc.) automatically
 * translate pre-rename directory paths to their new renamed directory paths.
 * The isolation state only rewrites paths that no live session owns any more.
 * @param ctx - Cordis context
 * @param iso - shared isolation state
 * @returns disposer
 */
export function patchFs(ctx, iso) {
  const fs = serviceOf(ctx, 'fs')
  if (!fs || typeof fs.resolve !== 'function') return () => {}

  const originalResolve = fs.resolve
  fs.resolve = async function resolve(path, options) {
    let target = path
    if (typeof path === 'string') {
      const rewritten = safe(() => iso.rewritePath?.(path))
      if (typeof rewritten === 'string' && rewritten !== '') target = rewritten
    }
    return await originalResolve.call(this, target, options)
  }

  return () => {
    fs.resolve = originalResolve
  }
}

/**
 * Wrap workingDirectory so tool executions (write, edit, bash, etc.) track renamed
 * session working directories without ever handing out a directory that belongs to
 * another session or no longer exists. A subagent keeps inheriting its parent's
 * directory, but it can no longer rename, rewrite or delete it.
 *
 * The recovery path also repairs sessions written before DSH 0.3, whose
 * `working-directory/change` events the host no longer reads: their directory is
 * taken from the session's own log, or from the directory that carries the
 * session's short id, and recorded with the event the running host understands.
 * @param ctx - Cordis context
 * @param iso - shared isolation state
 * @returns disposer
 */
export function patchWorkingDirectory(ctx, iso) {
  const wd = serviceOf(ctx, 'workingDirectory')
  if (!wd) return () => {}

  const originalGet = wd.get
  const originalEnsure = wd.ensure
  const originalSet = wd.set
  const hookInstalled = typeof originalGet === 'function'
    || typeof originalEnsure === 'function'
    || typeof originalSet === 'function'
  if (hookInstalled) iso.setWorkingDirectoryHookReady?.(true)

  const projected = session => safe(() => wd.workingDirectoryProjectionHandle?.stateOf?.(session))
  const recorded = session => safe(() => lastRecordedCwd(session))

  function publish(session, path) {
    if (!session || typeof session.append !== 'function') return
    if (projected(session) === path) return
    if (!appendCwd(session, path, wd)) {
      ctx.logger?.warn?.(`dsh-scratch-workspace: could not record ${path} on its session`)
    }
  }

  /** One existing directory this session may use, or undefined. */
  async function findSessionDir(sessionId, session, candidates) {
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate === '') continue
      if (!(await isDirectory(candidate))) continue
      if (claimedByOther(iso, candidate, sessionId)) continue
      if (foreignByName(candidate, sessionId, { iso, ctx, sessionObj: session })) continue
      return candidate
    }
    const short = shortSessionId(sessionId)
    for (const root of rootsFor(iso, candidates)) {
      let entries = []
      try {
        entries = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (shortIdOfDirName(entry.name) !== short) continue
        const dir = resolve(join(root, entry.name))
        if (claimedByOther(iso, dir, sessionId)) continue
        return dir
      }
    }
    return undefined
  }

  /** A subagent follows the directory of its nearest ancestor that still has one. */
  async function findAncestorDir(session) {
    const store = serviceOf(ctx, 'sessions')
    const seen = new Set()
    let parentId = session?.header?.parentSession
    while (typeof parentId === 'string' && parentId !== '' && !seen.has(parentId)) {
      seen.add(parentId)
      const parentSession = safe(() => store?.get?.(parentId))
      const dir = await findSessionDir(parentId, parentSession, [
        safe(() => iso.sessionPath?.(parentId)),
        recorded(parentSession),
        parentSession ? projected(parentSession) : undefined,
        parentSession?.header?.cwd,
      ])
      if (dir !== undefined) {
        // The ancestor owns the directory it recovered; the child only follows it.
        if (parentSession !== undefined) {
          iso.recordSessionPath?.(parentId, dir)
          iso.clearStale?.(parentId)
        }
        return dir
      }
      parentId = parentSession?.header?.parentSession
    }
    return undefined
  }

  /** A fresh directory for a session that has none left on disk. */
  async function createSessionDir(sessionId, candidates) {
    const roots = rootsFor(iso, candidates)
    if (roots.length === 0) return undefined
    const target = resolve(join(roots[0], `${SESSION_DIR_PREFIX}${shortSessionId(sessionId)}`))
    if (claimedByOther(iso, target, sessionId)) return undefined
    return await ensureDirectory(target) ? target : undefined
  }

  if (typeof originalGet === 'function') {
    wd.get = function get(session) {
      const sessionId = session?.id
      if (sessionId) {
        const isolated = safe(() => iso.sessionPath?.(sessionId))
        // A directory known to be missing is never handed out again.
        if (isolated !== undefined && safe(() => iso.isStale?.(sessionId, isolated)) !== true) return isolated
      }
      return originalGet.call(this, session)
    }
  }

  if (typeof originalEnsure === 'function') {
    wd.ensure = async function ensure(agent, signal) {
      const session = agent?.session
      const sessionId = session?.id
      const isolated = typeof sessionId === 'string' && sessionId !== ''
        ? safe(() => iso.sessionPath?.(sessionId))
        : undefined

      if (typeof sessionId === 'string' && sessionId !== '') {
        // A Host move wins over the directory this plugin recorded earlier. The
        // projection only counts as a move when it differs from the header's
        // original project; otherwise the session's own log is consulted, which
        // is how a session written before DSH 0.3 finds its directory again.
        const hostCurrent = projected(session)
        const current = (typeof hostCurrent === 'string' && hostCurrent !== '' && hostCurrent !== session?.header?.cwd)
          ? hostCurrent
          : recorded(session)
        if (typeof current === 'string' && current !== '' && current !== isolated
          && await isDirectory(current) && !claimedByOther(iso, current, sessionId)) {
          iso.recordSessionPath?.(sessionId, current)
          iso.clearStale?.(sessionId)
          publish(session, current)
          return current
        }
      }

      if (typeof isolated === 'string' && isolated !== '' && !claimedByOther(iso, isolated, sessionId)) {
        if (await isDirectory(isolated)) {
          iso.clearStale?.(sessionId)
          publish(session, isolated)
          return isolated
        }
        // The recorded directory disappeared (rename race, external delete, GC).
        iso.markStale?.(sessionId, isolated)
        if (await ensureDirectory(isolated)) {
          iso.clearStale?.(sessionId)
          publish(session, isolated)
          ctx.logger?.warn?.(`dsh-scratch-workspace: recreated missing session directory ${isolated}`)
          return isolated
        }
      }

      let restored
      try {
        restored = await originalEnsure.call(this, agent, signal)
      } catch (error) {
        // The host cannot restore a directory: recover this session's own, then
        // its parent's, and only then start a fresh one.
        const candidates = [isolated, recorded(session), projected(session), session?.header?.cwd]
        const inherited = await findAncestorDir(session)
        if (inherited !== undefined) {
          publish(session, inherited)
          ctx.logger?.warn?.(`dsh-scratch-workspace: session ${sessionId} follows its parent directory ${inherited}`)
          return inherited
        }
        const own = await findSessionDir(sessionId, session, candidates)
        if (own !== undefined) {
          iso.recordSessionPath?.(sessionId, own)
          iso.clearStale?.(sessionId)
          publish(session, own)
          ctx.logger?.warn?.(`dsh-scratch-workspace: recovered session ${sessionId} into ${own}`)
          return own
        }
        const created = await createSessionDir(sessionId, candidates)
        if (created === undefined) throw error
        iso.recordSessionPath?.(sessionId, created)
        iso.clearStale?.(sessionId)
        publish(session, created)
        ctx.logger?.warn?.(`dsh-scratch-workspace: created a fresh directory ${created} for session ${sessionId}`)
        return created
      }

      // Keep the isolation index consistent with a host recovery to the Workspace root.
      if (typeof restored === 'string' && restored !== isolated) {
        const root = safe(() => iso.ownerOf?.(restored))
        if (root !== undefined && root === restored) iso.forgetSession?.(sessionId)
      }
      return restored
    }
  }

  if (typeof originalSet === 'function') {
    wd.set = async function set(agent, path, signal, host) {
      const session = agent?.session
      const sessionId = session?.id
      const result = await originalSet.call(this, agent, path, signal, host)
      // Track a directory this session now owns: its own session directory, and
      // never one that belongs to somebody else (a subagent keeps inheriting its
      // parent's directory, which stays owned by the parent).
      if (typeof sessionId === 'string' && sessionId !== '' && typeof result === 'string' && result !== '') {
        const ownsResult = !claimedByOther(iso, result, sessionId)
          && shortIdOfDirName(basename(result)) === shortSessionId(sessionId)
        if (ownsResult) {
          iso.recordSessionPath?.(sessionId, result)
          iso.clearStale?.(sessionId)
        } else {
          // The Host moved the Session somewhere this plugin does not own
          // (a parent directory, a custom folder): stop projecting the old
          // isolated path over the Host's authoritative choice.
          const previous = safe(() => iso.sessionPath?.(sessionId))
          if (previous !== undefined && previous !== result) iso.forgetSession?.(sessionId)
        }
      }
      return result
    }
  }

  return () => {
    if (typeof originalGet === 'function') wd.get = originalGet
    if (typeof originalEnsure === 'function') wd.ensure = originalEnsure
    if (typeof originalSet === 'function') wd.set = originalSet
    if (hookInstalled) iso.setWorkingDirectoryHookReady?.(false)
  }
}

/* ------------------------------------------------------------------ *
 * Title-based directory naming
 * ------------------------------------------------------------------ */

/** Per-isolation-state chain of title renames, keyed by session id. */
const renameQueues = new WeakMap()

/** Run title renames of one session strictly one after another. */
function serializeRename(iso, sessionId, task) {
  const key = iso !== null && typeof iso === 'object' ? iso : renameQueues
  let queues = renameQueues.get(key)
  if (!queues) {
    queues = new Map()
    renameQueues.set(key, queues)
  }
  const previous = queues.get(sessionId) ?? Promise.resolve()
  const next = previous.then(task, task)
  const settled = next.then(() => {}, () => {})
  queues.set(sessionId, settled)
  void settled.then(() => {
    if (queues.get(sessionId) === settled) queues.delete(sessionId)
  })
  return next
}

/**
 * Rename a session's directory directly to reflect its determined human title.
 * Directly renames in-place without creating any symlinks or aliases, and
 * immediately synchronizes workingDirectory and live session state.
 *
 * The rename only happens for a directory this session owns: an inherited or
 * foreign directory (the parent session's sandbox, another session's folder) is
 * never moved. Renames of one session are serialized, so the title event and
 * the controller hook that both fire for one title change never race.
 * @param {string} sessionId
 * @param {string} title
 * @param {object} iso - isolation state
 * @param {object} registry - workspaceRegistry service
 * @param {object} [ctx] - Cordis context
 * @param {object} [sessionObj] - live session object if available
 */
export async function renameSessionDirToTitle(sessionId, title, iso, registry, ctx, sessionObj) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  return await serializeRename(iso, sessionId, () => renameOnce(sessionId, title, iso, registry, ctx, sessionObj))
}

async function renameOnce(sessionId, title, iso, registry, ctx, sessionObj) {
  let currentDir = safe(() => iso?.sessionPath?.(sessionId))
  if (!currentDir) {
    currentDir = await resolveSessionDir(undefined, { sessionId, iso, ctx, sessionObj, registry })
  }
  if (typeof currentDir !== 'string' || currentDir === '') return

  const clean = sanitizeTitleForPath(title)
  if (!clean) return

  const parent = safe(() => iso?.ownerOf?.(currentDir))
  if (typeof parent !== 'string' || parent === '') return
  // Never move a Workspace root, and only ever move session directories.
  if (parent === currentDir) return
  if (!SESSION_DIR_PATTERN.test(basename(currentDir))) return

  // Ownership: a directory another session owns, or one named after another
  // known session, is left exactly where it is.
  if (claimedByOther(iso, currentDir, sessionId)) return
  if (foreignByName(currentDir, sessionId, { iso, ctx, sessionObj, registry })) return
  if (!(await isDirectory(currentDir))) return

  const short = shortSessionId(sessionId)
  const targetName = `${SESSION_DIR_PREFIX}${clean}-${short}`
  const targetDir = resolve(join(parent, targetName))

  if (targetDir === currentDir) return
  if (await pathExists(targetDir)) return
  if (claimedByOther(iso, targetDir, sessionId)) return

  try {
    // 1. Direct in-place rename — no symlinks or aliases created
    await rename(currentDir, targetDir)
  } catch {
    // Ignore rename failures gracefully to avoid disrupting active session
    return
  }

  // 2. Record the rename for this session only, so path rewriting stays scoped
  iso?.recordRename?.(currentDir, targetDir, sessionId)

  // 3. Update the isolation mapping immediately (source of truth for workingDirectory)
  iso?.recordSessionPath?.(sessionId, targetDir)
  iso?.clearStale?.(sessionId)

  // 4. Update workspaceRegistry index
  if (typeof registry?.rememberSessionPath === 'function') {
    try {
      registry.rememberSessionPath(sessionId, targetDir)
    } catch {}
  }

  // 5. Record the new directory on the live session with the event this host reads
  const sessionsService = serviceOf(ctx, 'sessions')
  const agentsService = serviceOf(ctx, 'agents')

  const liveAgent = safe(() => agentsService?.get?.(sessionId))
  const targetSession = sessionObj
    ?? safe(() => sessionsService?.get?.(sessionId)?.session)
    ?? safe(() => sessionsService?.get?.(sessionId))
    ?? liveAgent?.session

  if (targetSession) appendCwd(targetSession, targetDir, serviceOf(ctx, 'workingDirectory'))

  // 6. Post-rename guard: an in-flight tool call may re-create the old path.
  // Its entries are merged into the new directory without overwriting anything,
  // and the old path is removed only once it is empty — and only while no
  // session owns that path.
  const guardCheck = async () => {
    try {
      if (ownerSessionOf(iso, currentDir) !== undefined) return
      if (claimedByOther(iso, currentDir, sessionId)) return
      if (!(await pathExists(currentDir))) return
      if (!(await isDirectory(targetDir))) return
      const merged = await mergeDirectoryInto(currentDir, targetDir, { logger: ctx?.logger })
      if (!merged.removed && await pathExists(currentDir)) {
        ctx?.logger?.warn?.(`dsh-scratch-workspace: kept ${currentDir} after a rename (${merged.failed} entries could not be moved)`)
      }
    } catch {}
  }
  setTimeout(guardCheck, 500)?.unref?.()
  setTimeout(guardCheck, 2000)?.unref?.()
  setTimeout(guardCheck, 6000)?.unref?.()
  return { sessionId, from: currentDir, to: targetDir }
}

/* ------------------------------------------------------------------ *
 * Public service API
 * ------------------------------------------------------------------ */

/**
 * Public service API for scratch workspace management.
 * @param ctx - Cordis context.
 * @param iso - shared isolation state.
 * @returns service API.
 */
export function isolatedSessionsApi(ctx, iso) {
  const registry = () => serviceOf(ctx, 'workspaceRegistry')
  const requirePath = (workspaceId) => {
    const reg = registry()
    const path = workspaceDirectoryOf(reg, reg?.get?.(workspaceId))
    if (typeof path !== 'string' || path === '') {
      throw new Error(`dsh-scratch-workspace: unknown workspace ${JSON.stringify(workspaceId)}`)
    }
    return path
  }

  const defaultPath = () => safe(() => iso.defaultPath?.())
  const markerOptions = path => ({ isDefault: path !== undefined && path === defaultPath() })
  const hooksReady = () => (typeof iso.hooksReady === 'function' ? iso.hooksReady() === true : true)
  const verifiedOf = path => (typeof iso.isVerifiedPath === 'function' ? iso.isVerifiedPath(path) === true : false)

  /**
   * Truthful isolation state for one directory: disk marker, effective
   * in-process state (hook + scanned root), and whether a real new Session
   * has already confirmed the isolated directory.
   */
  async function stateOfPath(path) {
    const normalized = resolve(path)
    const markerWritten = await isIsolatedOnDisk(normalized, defaultPath())
    const hookReady = hooksReady()
    const effective = hookReady && iso.roots().includes(normalized)
    if (!effective) iso.forgetVerified?.(normalized)
    return {
      path: normalized,
      markerWritten,
      effective,
      verified: effective && verifiedOf(normalized),
      hookReady,
    }
  }

  return {
    list: () => [...iso.roots()],
    hooksReady,
    /** Effective isolation for one Workspace id. */
    isIsolated: workspaceId => hooksReady() && iso.workspaceRoot(workspaceId) !== undefined,
    async stateOf(workspaceId) {
      return { workspaceId, ...(await stateOfPath(requirePath(workspaceId))) }
    },
    async stateOfPath(path) {
      return await stateOfPath(path)
    },
    /** Whether one directory isolates its sessions right now, read from disk. */
    async isIsolatedPath(path) {
      return await isIsolatedOnDisk(path, defaultPath())
    },
    /** Absolute paths of every registered Workspace. */
    workspacePaths: () => {
      const reg = registry()
      return (reg?.list?.() ?? [])
        .map(workspace => workspaceDirectoryOf(reg, workspace))
        .filter(path => typeof path === 'string' && path !== '')
    },
    async setIsolated(workspaceId, enabled) {
      const path = requirePath(workspaceId)
      const markerWritten = await setIsolated(path, enabled, markerOptions(path))
      if (!markerWritten) iso.forgetVerified?.(path)
      await iso.scan()
      const state = await stateOfPath(path)
      return { workspaceId, ...state, isolates: state.effective, markerWritten }
    },
    async setIsolatedPath(path, enabled) {
      const normalized = resolve(path)
      const markerWritten = await setIsolated(normalized, enabled, markerOptions(normalized))
      if (!markerWritten) iso.forgetVerified?.(normalized)
      await iso.scan()
      const state = await stateOfPath(normalized)
      return { ...state, isolates: state.effective, markerWritten }
    },
    async cleanOrphans(options = {}) {
      const registryInstance = registry()
      const known = new Set()
      const archived = new Set(registryInstance?.archivedSessionIds ?? [])
      for (const ws of registryInstance?.list?.() ?? []) {
        for (const id of ws.sessionIds ?? []) {
          if (!archived.has(id)) known.add(id)
        }
      }
      // Live sessions, including subagent sessions that never attach to a Workspace
      for (const session of safe(() => serviceOf(ctx, 'sessions')?.list?.()) ?? []) {
        const id = session?.id ?? session?.header?.id
        if (typeof id === 'string' && id !== '' && !archived.has(id)) known.add(id)
      }
      for (const id of safe(() => iso.sessionIds?.()) ?? []) known.add(id)

      return await cleanOrphans({
        roots: iso.gcRoots?.() ?? iso.roots(),
        knownSessionIds: known,
        liveDirs: new Set(safe(() => iso.liveDirs?.()) ?? []),
        ...options,
        logger: ctx.logger,
      })
    },
  }
}
