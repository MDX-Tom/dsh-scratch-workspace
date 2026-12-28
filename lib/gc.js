/**
 * Disk Cleanliness (磁盘常态洁净): Lifecycle garbage collection for ephemeral
 * session directories and empty abandoned folders.
 *
 * Safety invariants:
 * - A directory that still holds files is never deleted. Removal goes through
 *   {@link removeSessionDir}, which only deletes system junk files and then
 *   calls a non-recursive `rmdir`, so it fails on any remaining content.
 * - Merging one directory into another never overwrites and never drops a
 *   file: conflicting names are kept side by side with a `.conflict-…` suffix,
 *   and the source directory is only removed once it is truly empty.
 * @module dsh-scratch-workspace/lib/gc
 */

import { lstat, readdir, readlink, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { SESSION_DIR_PATTERN, sameOrInside } from './isolate.js'
import { serviceOf } from './host.js'

/** Default TTL after which an orphan directory with content is reported: 24 hours. */
export const DEFAULT_ORPHAN_TTL_MS = 24 * 60 * 60 * 1000

/** Grace period for empty abandoned session folders: 5 minutes. */
export const EMPTY_SESSION_GRACE_MS = 5 * 60 * 1000

/** Operating-system artefacts that never count as content. */
const JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db'])

/**
 * Check whether a directory is empty (ignoring system artifacts like .DS_Store).
 * @param dir - absolute directory path.
 * @returns true if directory contains no meaningful files.
 */
export async function isDirectoryEmpty(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.every(entry => JUNK_FILES.has(entry.name))
  } catch {
    return false
  }
}

/**
 * Remove one session directory, but only while it is empty.
 *
 * System junk files are deleted first, then the directory itself with a
 * non-recursive `rmdir`. Any real content makes the removal fail and the
 * directory stays exactly as it was.
 * @param sessionDir - absolute path of session directory.
 * @returns whether the directory is gone.
 */
export async function removeSessionDir(sessionDir) {
  if (typeof sessionDir !== 'string' || sessionDir === '') return false
  try {
    const entries = await readdir(sessionDir, { withFileTypes: true })
    if (!entries.every(entry => JUNK_FILES.has(entry.name))) return false
    for (const entry of entries) {
      await rm(join(sessionDir, entry.name), { force: true })
    }
    await rmdir(sessionDir)
    return true
  } catch {
    return false
  }
}

async function exists(path) {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** A free sibling name for a conflicting entry: `name.conflict-<stamp>[-n].ext`. */
async function conflictName(dir, name, stamp) {
  const ext = extname(name)
  const stem = ext !== '' && ext !== name ? name.slice(0, -ext.length) : name
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt}`
    const candidate = `${stem}.conflict-${stamp}${suffix}${ext}`
    if (!(await exists(join(dir, candidate)))) return candidate
  }
  throw new Error(`no free conflict name for ${name} in ${dir}`)
}

/**
 * Move every entry of `source` into `target` without losing anything.
 *
 * - An entry whose name is free in `target` is renamed into place.
 * - Two directories with the same name are merged recursively.
 * - Any other clash keeps both: the moved entry gets a `.conflict-<stamp>` name.
 *
 * The source directory is removed only when it ends up empty, using a
 * non-recursive `rmdir`. A failed move leaves the entry in `source`.
 * @param source - directory to drain.
 * @param target - directory that receives the entries (must exist).
 * @param options - `{ logger }`.
 * @returns `{ moved, conflicts, failed, removed }`.
 */
export async function mergeDirectoryInto(source, target, { logger, stamp = Date.now() } = {}) {
  const result = { moved: 0, conflicts: 0, failed: 0, removed: false }
  let entries = []
  try {
    entries = await readdir(source, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (JUNK_FILES.has(entry.name)) continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    try {
      if (!(await exists(to))) {
        await rename(from, to)
        result.moved += 1
        continue
      }
      const targetIsDir = (await lstat(to)).isDirectory()
      if (entry.isDirectory() && targetIsDir) {
        const nested = await mergeDirectoryInto(from, to, { logger, stamp })
        result.moved += nested.moved
        result.conflicts += nested.conflicts
        result.failed += nested.failed
        continue
      }
      const alias = await conflictName(target, entry.name, stamp)
      await rename(from, join(target, alias))
      result.conflicts += 1
      logger?.warn?.(`dsh-scratch-workspace: kept conflicting ${from} as ${join(target, alias)}`)
    } catch (error) {
      result.failed += 1
      logger?.warn?.(`dsh-scratch-workspace: could not move ${from} into ${target}: ${error?.message ?? error}`)
    }
  }
  result.removed = await removeSessionDir(source)
  return result
}

/**
 * Normalize session ID to its 8-char short prefix for directory matching.
 * @param id - full session ID (e.g. "session-de59473b-0408-...")
 * @returns 8-character hex prefix
 */
export function shortSessionId(id) {
  const flattened = String(id).replace(/^session-/, '').replaceAll('-', '')
  return flattened.slice(0, 8).toLowerCase()
}

/** Whether a symlink in `root` points back inside `root` (or nowhere at all). */
async function isOwnSymlink(root, linkPath) {
  try {
    const target = resolve(dirname(linkPath), await readlink(linkPath))
    const alive = await stat(linkPath).then(() => true, () => false)
    return !alive || sameOrInside(root, target)
  } catch {
    return false
  }
}

/**
 * Scan isolating roots and clean up empty abandoned session folders.
 *
 * Directories in `liveDirs` belong to a session that is still running and are
 * never touched. Only an **empty** directory is ever removed, and only after
 * the grace period. A directory that holds work products is never deleted,
 * even when no session claims it any more; it is merely reported.
 *
 * A pre-rename leftover (`session-<short>` next to `session-<title>-<short>`
 * of a known session) is drained into the titled folder with
 * {@link mergeDirectoryInto}, which never overwrites or drops a file.
 * @param options - execution parameters.
 * @returns summary of cleaned directories.
 */
export async function cleanOrphans({
  roots = [],
  knownSessionIds = new Set(),
  liveDirs = new Set(),
  orphanTtlMs = DEFAULT_ORPHAN_TTL_MS,
  emptyGraceMs = EMPTY_SESSION_GRACE_MS,
  now = Date.now(),
  logger,
} = {}) {
  const cleaned = []
  const knownShortIds = new Set([...knownSessionIds].map(shortSessionId))
  const protectedDirs = liveDirs instanceof Set ? liveDirs : new Set(liveDirs ?? [])
  let scannedCount = 0

  for (const root of roots) {
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    scannedCount += entries.length

    // Index titled folders in this root: shortId -> titledDirPath
    const titledFolders = new Map()
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = entry.name.match(SESSION_DIR_PATTERN)
      if (match && match[1]) {
        const short = match[2].split('-')[0].toLowerCase()
        titledFolders.set(short, join(root, entry.name))
      }
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        const match = entry.name.match(SESSION_DIR_PATTERN)
        if (!match) continue
        const linkPath = join(root, entry.name)
        if (protectedDirs.has(linkPath)) continue
        // Only the aliases older plugin versions created: dangling, or pointing
        // back into this same root. A user's own link elsewhere is left alone.
        if (!(await isOwnSymlink(root, linkPath))) continue
        await rm(linkPath, { force: true }).catch(() => {})
        cleaned.push({ path: linkPath, reason: 'legacy-symlink' })
        logger?.info?.(`dsh-scratch-workspace gc: removed legacy symlink ${linkPath}`)
        continue
      }
      if (!entry.isDirectory()) continue
      const match = entry.name.match(SESSION_DIR_PATTERN)
      if (!match) continue

      const dirPath = join(root, entry.name)
      if (protectedDirs.has(dirPath)) continue
      const folderShort = (match[2] ?? match[1] ?? '').split('-')[0].toLowerCase()
      const hasSession = knownShortIds.has(folderShort)

      try {
        // Case 0: Pre-rename leftover of a known session whose titled folder exists.
        // Its files are merged losslessly; the leftover goes only once empty.
        if (!match[1] && hasSession && titledFolders.has(folderShort)) {
          const titledDir = titledFolders.get(folderShort)
          if (protectedDirs.has(titledDir)) continue
          const merged = await mergeDirectoryInto(dirPath, titledDir, { logger })
          if (merged.removed) {
            cleaned.push({ path: dirPath, reason: 'pre-rename-duplicate' })
            logger?.info?.(`dsh-scratch-workspace gc: merged pre-rename duplicate ${dirPath} into ${titledDir}`)
          } else {
            logger?.warn?.(`dsh-scratch-workspace gc: kept pre-rename duplicate ${dirPath} (${merged.failed} entries could not be moved)`)
          }
          continue
        }

        const info = await stat(dirPath)
        const ageMs = now - info.mtimeMs

        // Case 1: Empty abandoned session folder, only after the grace period.
        const empty = await isDirectoryEmpty(dirPath)
        if (empty && ageMs >= emptyGraceMs) {
          if (await removeSessionDir(dirPath)) {
            cleaned.push({ path: dirPath, reason: 'empty-abandoned' })
            logger?.info?.(`dsh-scratch-workspace gc: removed empty session dir ${dirPath}`)
          }
          continue
        }

        // Case 2: An orphan directory that still holds files is reported, never deleted.
        if (!hasSession && !empty && ageMs > orphanTtlMs) {
          logger?.warn?.(
            `dsh-scratch-workspace gc: kept orphan session dir with content ${dirPath}`,
          )
        }
      } catch {
        // Ignore races with active filesystem operations
      }
    }
  }

  cleaned.cleanedCount = cleaned.length
  cleaned.scannedCount = scannedCount
  return cleaned
}

/**
 * Setup automatic periodic GC.
 * @param ctx - Cordis context.
 * @param iso - shared isolation state.
 * @param options - GC interval and TTL configuration.
 * @returns disposer function.
 */
export function setupAutoGc(ctx, iso, {
  intervalMs = 30 * 60 * 1000,
  orphanTtlMs = DEFAULT_ORPHAN_TTL_MS,
} = {}) {
  let timer = null
  let running = false

  async function collectKnownSessions() {
    const ids = new Set()
    // Live sessions from registry
    const registry = serviceOf(ctx, 'workspaceRegistry')
    const workspaces = registry?.list?.() ?? []
    const archived = new Set(registry?.archivedSessionIds ?? [])
    for (const ws of workspaces) {
      for (const id of ws.sessionIds ?? []) {
        if (!archived.has(id)) ids.add(id)
      }
    }
    // Live agents
    const agents = serviceOf(ctx, 'agents')
    if (typeof agents?.list === 'function') {
      try {
        for (const ag of agents.list() ?? []) if (ag?.id && !archived.has(ag.id)) ids.add(ag.id)
      } catch {}
    }
    // Live session store, including subagent sessions that never attach to a Workspace
    const store = serviceOf(ctx, 'sessions')
    if (typeof store?.list === 'function') {
      try {
        for (const session of store.list() ?? []) {
          const id = session?.id ?? session?.header?.id
          if (typeof id === 'string' && id !== '' && !archived.has(id)) ids.add(id)
        }
      } catch {}
    }
    // Directories the isolation index already tracks
    try {
      for (const id of iso.sessionIds?.() ?? []) if (!archived.has(id)) ids.add(id)
    } catch {}
    // Stored headers if available
    try {
      const stored = await registry?.listStoredHeaders?.()
      if (Array.isArray(stored)) {
        for (const h of stored) if (h?.id && !archived.has(h.id)) ids.add(h.id)
      }
    } catch {}

    return ids
  }

  async function triggerGc() {
    if (running) return
    running = true
    try {
      const known = await collectKnownSessions()
      const roots = iso.gcRoots?.() ?? iso.roots()
      let liveDirs = []
      try {
        liveDirs = iso.liveDirs?.() ?? []
      } catch {}
      await cleanOrphans({
        roots,
        knownSessionIds: known,
        liveDirs,
        orphanTtlMs,
        logger: ctx.logger,
      })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-scratch-workspace gc failed: ${error?.message ?? error}`)
    } finally {
      running = false
    }
  }

  // Initial GC after host settles (10 seconds)
  const initialTimeout = setTimeout(triggerGc, 10_000)
  initialTimeout?.unref?.()

  // Periodic GC
  timer = setInterval(triggerGc, intervalMs)
  timer?.unref?.()

  return () => {
    clearTimeout(initialTimeout)
    if (timer) clearInterval(timer)
  }
}
