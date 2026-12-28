/**
 * Shared isolation state: tracks which Workspace directories isolate sessions,
 * session directory mappings, directory ownership, and redirect locks.
 *
 * Ownership is the safety net that keeps one session from adopting, renaming or
 * deleting another session's directory: every recorded session directory has
 * exactly one owner session id, and renames are remembered per session so a
 * stale path is never rewritten into somebody else's directory.
 * @module dsh-scratch-workspace/lib/state
 */

import { isIsolated, owningRoot, sameOrInside } from './isolate.js'
import { serviceOf, workspaceDirectoryOf } from './host.js'

/**
 * Build the state holder over a live Workspace registry.
 * @param ctx - Cordis context.
 * @returns state API.
 */
export function createIsolationState(ctx) {
  const registry = () => {
    const candidates = [serviceOf(ctx, 'workspaceRegistry'), ctx?.workspaceRegistry]
    let best
    let bestSize = -1
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null || candidate === best) continue
      let size
      try {
        const list = candidate.list?.()
        size = Array.isArray(list) ? list.length : 0
      } catch {
        continue
      }
      // Prefer the instance that actually knows Workspaces (a Cordis 4 root
      // service can differ from a stale local reference during startup).
      if (size > bestSize) {
        best = candidate
        bestSize = size
      }
    }
    return best ?? ctx?.workspaceRegistry
  }

  async function settledRegistry(signal) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = registry()
      if ((candidate?.list?.().length ?? 0) > 0) return candidate
      await new Promise(resolve => setTimeout(resolve, 5))
      if (signal?.aborted === true) return undefined
    }
    return registry()
  }

  /** Canonical paths of currently isolating Workspaces. */
  let roots = []
  /** Former isolating roots that still contain this plugin's tracked session directories. */
  const retiredRoots = new Set()
  /** In-flight redirect counter. */
  let redirects = 0
  /** Incremented whenever a redirect begins or ends, invalidating in-flight scans. */
  let redirectGeneration = 0
  /** Serialization tail for scans. */
  let tail = Promise.resolve()
  /** A scan that is queued but has not started yet. */
  let queued = null
  /** Map of sessionId -> private sessionDir. */
  const sessionPathMap = new Map()
  /** Reverse index: sessionDir -> owning sessionId. */
  const dirOwnerMap = new Map()
  /** Map of sessionId -> Map(oldDir, targetDir) for title-based renames. */
  const renamedPathsMap = new Map()
  /** Renames recorded without a session id (legacy callers). */
  const unscopedRenames = new Map()
  /** Map of sessionId -> Set(dir) known to be missing on disk. */
  const stalePaths = new Map()
  /** Workspace roots whose last isolated Session creation was confirmed. */
  const verifiedRoots = new Set()
  /** Host hooks installed by this plugin; effective state requires them. */
  let createHookReady = false
  let workingDirectoryHookReady = false

  /** Find the default workspace's directory if available. */
  function defaultWorkspacePath() {
    const reg = registry()
    const list = reg?.list?.() ?? []
    // DSH 0.4 keeps the default workspace id on the registry's durable global
    // state; the title/id spellings also cover earlier releases and fixtures.
    let defaultId
    try {
      defaultId = reg?.global?.get?.()?.defaultWorkspaceId ?? reg?.state?.defaultWorkspaceId
    } catch {}
    const def = list.find(w => (typeof defaultId === 'string' && w.id === defaultId)
      || w.id === 'default-workspace'
      || w.title === 'default-workspace'
      || w.record?.isDefault === true)
    const directory = workspaceDirectoryOf(reg, def)
    if (typeof directory === 'string' && directory !== '') return directory
    return serviceOf(ctx, 'sessionController')?.defaultCwd
  }

  /**
   * One scan attempt. Returns null without committing when a redirect window
   * overlaps the scan, so roots can never be derived from a temporarily
   * redirected Workspace/Environment directory.
   */
  async function scanOnce() {
    if (redirects > 0) return null
    const generation = redirectGeneration
    const reg = registry()
    const workspaces = reg?.list?.() ?? []
    const defPath = defaultWorkspacePath()
    const found = []
    for (const workspace of workspaces) {
      const path = workspaceDirectoryOf(reg, workspace)
      if (typeof path !== 'string' || path === '') continue
      if (await isIsolated(path, defPath)) found.push(path)
    }
    // A redirect began/ended while filesystem probes were awaiting. Discard
    // this snapshot; the caller (or endRedirect) runs a fresh scan.
    if (redirects > 0 || redirectGeneration !== generation) return null
    const previousRoots = roots
    roots = found
    const trackedDirs = [...new Set([...sessionPathMap.values(), ...dirOwnerMap.keys()])]
    for (const oldRoot of previousRoots) {
      if (roots.includes(oldRoot)) continue
      if (trackedDirs.some(dir => dir !== oldRoot && sameOrInside(oldRoot, dir))) retiredRoots.add(oldRoot)
    }
    pruneRetiredRoots()
    for (const verified of [...verifiedRoots]) {
      if (!roots.includes(verified)) verifiedRoots.delete(verified)
    }
    // A directory that just became an isolating root is nobody's private directory.
    for (const [id, path] of [...sessionPathMap.entries()]) {
      if (!roots.includes(path)) continue
      sessionPathMap.delete(id)
      if (dirOwnerMap.get(path) === id) dirOwnerMap.delete(path)
    }
    return [...roots]
  }

  /** Remember former roots while they still own a tracked session directory. */
  function pruneRetiredRoots() {
    const trackedDirs = [...new Set([...sessionPathMap.values(), ...dirOwnerMap.keys()])]
    for (const root of retiredRoots) {
      if (roots.includes(root) || !trackedDirs.some(dir => dir !== root && sameOrInside(root, dir))) {
        retiredRoots.delete(root)
      }
    }
  }

  function schedule() {
    // Coalesce: every caller gets a scan that starts after its request, but
    // requests that pile up while one scan waits share that single scan.
    if (queued !== null) return queued
    const next = tail.then(async () => {
      queued = null
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = await scanOnce()
        if (result !== null) return result
        // A redirect is still open: keep the last committed roots and let
        // endRedirect() schedule the authoritative post-window scan.
        if (redirects > 0) return [...roots]
      }
      return [...roots]
    })
    queued = next
    tail = next.then(() => {}, () => {})
    return next
  }

  /** Run an immediate scan or return the last committed roots. */
  async function scanNow() {
    const result = await scanOnce()
    return result ?? [...roots]
  }

  function workspaceRoot(workspaceId) {
    const reg = registry()
    const workspace = reg?.get?.(workspaceId)
    const path = workspaceDirectoryOf(reg, workspace)
    if (typeof path !== 'string' || path === '') return undefined
    return roots.includes(path) ? path : undefined
  }

  /** Main directory of one Workspace, read through the current DSH layout. */
  function directoryOf(workspaceId) {
    const reg = registry()
    return workspaceDirectoryOf(reg, reg?.get?.(workspaceId))
  }

  /**
   * Bind one directory to one session.
   * @returns false when another session already owns that directory.
   */
  function recordSessionPath(id, path) {
    if (typeof id !== 'string' || id === '' || typeof path !== 'string' || path === '') return false
    // An isolating Workspace root is shared by every session in it and is never
    // one session's private directory, so it is never bound to a session.
    if (roots.includes(path)) return false
    const previous = sessionPathMap.get(id)
    if (previous === path) {
      stalePaths.get(id)?.delete(path)
      return true
    }
    const owner = dirOwnerMap.get(path)
    if (owner !== undefined && owner !== id) return false
    if (previous !== undefined) dirOwnerMap.delete(previous)
    stalePaths.delete(id)
    sessionPathMap.set(id, path)
    dirOwnerMap.set(path, id)
    return true
  }

  function forgetSession(id) {
    if (typeof id !== 'string' || id === '') return
    const previous = sessionPathMap.get(id)
    if (previous !== undefined && dirOwnerMap.get(previous) === id) dirOwnerMap.delete(previous)
    sessionPathMap.delete(id)
    stalePaths.delete(id)
    renamedPathsMap.delete(id)
  }

  function chainRename(map, oldDir, targetDir) {
    map.set(oldDir, targetDir)
    // Update transitive renames: if X -> oldDir, update to X -> targetDir
    for (const [prevOld, prevTarget] of map.entries()) {
      if (prevTarget === oldDir) map.set(prevOld, targetDir)
    }
  }

  function recordRename(oldDir, targetDir, sessionId) {
    if (typeof oldDir !== 'string' || typeof targetDir !== 'string') return
    if (oldDir === '' || targetDir === '' || oldDir === targetDir) return
    if (typeof sessionId === 'string' && sessionId !== '') {
      let map = renamedPathsMap.get(sessionId)
      if (!map) {
        map = new Map()
        renamedPathsMap.set(sessionId, map)
      }
      chainRename(map, oldDir, targetDir)
      return
    }
    chainRename(unscopedRenames, oldDir, targetDir)
  }

  const inside = (p, dir) => p === dir || p.startsWith(dir + '/') || p.startsWith(dir + '\\')

  /**
   * Translate a pre-rename path to its current location.
   * A scoped call only follows that session's own renames; an unscoped call
   * only follows renames of directories no live session owns any more.
   */
  function rewritePath(p, sessionId) {
    if (typeof p !== 'string' || p === '') return p
    if (typeof sessionId === 'string' && sessionId !== '') {
      const map = renamedPathsMap.get(sessionId)
      if (!map) return p
      for (const [oldDir, targetDir] of map.entries()) {
        if (!inside(p, oldDir)) continue
        // A directory this session still owns is live: never rewrite it.
        if (dirOwnerMap.get(p) === sessionId) return p
        return targetDir + p.slice(oldDir.length)
      }
      return p
    }
    for (const map of [unscopedRenames, ...renamedPathsMap.values()]) {
      for (const [oldDir, targetDir] of map.entries()) {
        if (!inside(p, oldDir)) continue
        if (dirOwnerMap.has(oldDir)) continue
        return targetDir + p.slice(oldDir.length)
      }
    }
    return p
  }

  return {
    scan: schedule,
    settledRegistry,
    scanNow,
    workspaceRoot,
    directoryOf,
    /** Path of the default workspace, which isolates unless opted out. */
    defaultPath: () => defaultWorkspacePath(),
    roots: () => [...roots],
    /** Whether the create and working-directory hooks are installed now. */
    hooksReady: () => createHookReady && workingDirectoryHookReady,
    setCreateHookReady: value => { createHookReady = value === true },
    setWorkingDirectoryHookReady: value => { workingDirectoryHookReady = value === true },
    /** Mark a root verified after an isolated Session creation was observed. */
    markVerified: root => {
      if (typeof root === 'string' && root !== '') verifiedRoots.add(root)
    },
    forgetVerified: root => {
      if (typeof root === 'string') verifiedRoots.delete(root)
    },
    isVerifiedPath: root => typeof root === 'string' && verifiedRoots.has(root),
    ownerOf: path => (typeof path === 'string' ? owningRoot([...roots, ...retiredRoots], path) : undefined),
    retiredRoots: () => [...retiredRoots],
    gcRoots: () => [...new Set([...roots, ...retiredRoots])],
    pruneRetiredRoots,
    recordSessionPath,
    sessionPath: id => sessionPathMap.get(id),
    /** The session that owns one directory, when it is tracked. */
    ownerSessionOf: path => (typeof path === 'string' ? dirOwnerMap.get(path) : undefined),
    /** Every session id with a tracked directory. */
    sessionIds: () => [...sessionPathMap.keys()],
    /** Every directory currently owned by a live session. */
    liveDirs: () => [...dirOwnerMap.keys()],
    forgetSession,
    /** Remember that one tracked directory is missing on disk. */
    markStale: (id, path) => {
      if (typeof id !== 'string' || id === '' || typeof path !== 'string' || path === '') return
      let set = stalePaths.get(id)
      if (!set) {
        set = new Set()
        stalePaths.set(id, set)
      }
      set.add(path)
    },
    isStale: (id, path) => stalePaths.get(id)?.has(path) === true,
    clearStale: id => { stalePaths.delete(id) },
    recordRename,
    rewritePath,
    beginRedirect: () => {
      redirects += 1
      redirectGeneration += 1
    },
    endRedirect: () => {
      redirects = Math.max(0, redirects - 1)
      redirectGeneration += 1
      if (redirects === 0) void schedule().catch(() => {})
    },
    clear: () => {
      roots = []
      retiredRoots.clear()
      sessionPathMap.clear()
      dirOwnerMap.clear()
      renamedPathsMap.clear()
      unscopedRenames.clear()
      stalePaths.clear()
      verifiedRoots.clear()
    },
  }
}
