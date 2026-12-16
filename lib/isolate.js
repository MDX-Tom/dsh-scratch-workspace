/**
 * Isolation policy: which directories isolate their sessions, and where one
 * session's private directory lands.
 *
 * The durable marker is a per-directory `.dsh-isolate` file. In addition,
 * default-workspace can be automatically isolated to keep ad-hoc explorations
 * clean without manual intervention.
 * @module dsh-scratch-workspace/lib/isolate
 */

import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

/** Marker file that switches one directory to per-session working folders. */
export const MARKER_NAME = '.dsh-isolate'

/**
 * Opt-out marker for the default workspace, which isolates without a marker.
 * Its presence turns the automatic isolation of default-workspace off.
 */
export const OPT_OUT_MARKER_NAME = '.dsh-isolate-off'

/** Prefix of every per-session working directory. */
export const SESSION_DIR_PREFIX = 'session-'

/**
 * Regex matching session directory names, supporting both raw shortIds and titled formats.
 * Session ids are lowercase UUIDs, so only lowercase hex is accepted for the id part.
 */
export const SESSION_DIR_PATTERN = /^session-(?:(.*)-)?([0-9a-f]{8,36}(?:-\d+)?)$/

/**
 * The short session id encoded in one directory name.
 * @param {string} name - directory basename.
 * @returns {string|undefined} the lowercase short id, or undefined for other names.
 */
export function shortIdOfDirName(name) {
  if (typeof name !== 'string') return undefined
  const match = name.match(SESSION_DIR_PATTERN)
  if (!match) return undefined
  const short = (match[2] ?? match[1] ?? '').split('-')[0].toLowerCase()
  return short === '' ? undefined : short
}

/** Whether one directory name belongs to the session-directory family. */
export function isSessionDirName(name) {
  return shortIdOfDirName(name) !== undefined
}

/**
 * Sanitize a human session title for filesystem folder naming.
 * Strips path separators, illegal filename characters, and limits length.
 * @param {string} title
 * @param {number} [maxChars=30]
 * @returns {string}
 */
export function sanitizeTitleForPath(title, maxChars = 30) {
  if (typeof title !== 'string') return ''
  const cleaned = title
    .replace(/[\/\\:*?"<>|#\x00-\x1f\x7f]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
  // Slice by code point so an emoji is never cut into a lone surrogate, then
  // drop leading/trailing dashes and dots (Windows rejects trailing dots).
  return Array.from(cleaned).slice(0, maxChars).join('').replace(/^[-.]+|[-.]+$/gu, '')
}

/**
 * Whether a session title is meaningful (not a default placeholder).
 * @param {string} title
 * @returns {boolean}
 */
export function isMeaningfulTitle(title) {
  if (typeof title !== 'string') return false
  const trimmed = title.trim().toLowerCase()
  if (!trimmed) return false
  const placeholders = new Set([
    '新会话', '新建会话', 'new session', 'new chat', 'untitled', '新任务', 'new task'
  ])
  return !placeholders.has(trimmed)
}

/** The one separator that follows a root spelling in a prefix test. */
const SEPARATORS = new Set(['/', '\\'])

/** Whether `child` is `root` itself or lies inside it (both canonical absolute paths). */
export function sameOrInside(root, child) {
  if (child === root) return true
  const prefix = root !== '' && SEPARATORS.has(root.at(-1)) ? root : root + sep
  return child.startsWith(prefix)
}

/**
 * Whether one directory currently isolates its sessions.
 *
 * A directory isolates when it carries the `.dsh-isolate` marker. The default
 * workspace isolates without a marker unless it carries the opt-out marker
 * `.dsh-isolate-off`.
 * @param root - absolute directory path.
 * @param defaultPath - optional default workspace path to auto-isolate.
 * @returns true when marked or when matching the default workspace.
 */
export async function isIsolated(root, defaultPath) {
  if (typeof root !== 'string' || root === '') return false
  if (await isFile(join(root, MARKER_NAME))) return true
  if (defaultPath && root === defaultPath) return !(await isFile(join(root, OPT_OUT_MARKER_NAME)))
  return false
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** The comment a freshly written marker carries. */
const MARKER_TEXT = [
  '# DeepSeek Harness per-session working directories',
  '#',
  '# While this file exists, every new session created in this directory works in',
  '# its own "session-<id>" subfolder instead of the directory itself, so',
  '# concurrent sessions cannot overwrite each other\'s files.',
  '#',
  '# Delete this file to share one working directory again. Sessions already',
  '# created keep the folder they were created in. The default workspace isolates',
  '# even without this file; use /scratch disable there instead.',
  '',
].join('\n')

/** The comment an opt-out marker carries. */
const OPT_OUT_TEXT = [
  '# DeepSeek Harness per-session working directories: OFF',
  '#',
  '# This is the default workspace, which normally gives every new session its',
  '# own "session-<id>" subfolder. While this file exists it does not.',
  '# Delete this file (or run /scratch enable) to turn isolation back on.',
  '',
].join('\n')

/**
 * Enable or disable isolation for one existing directory by writing or removing its markers.
 *
 * The directory must already exist; nothing is created on the way. For the
 * default workspace, disabling writes the opt-out marker because that
 * directory isolates even without `.dsh-isolate`.
 * @param root - absolute directory path.
 * @param enabled - target state.
 * @param options - `{ isDefault }` marks the default workspace.
 * @returns the state that is now on disk.
 */
export async function setIsolated(root, enabled, { isDefault = false } = {}) {
  if (typeof root !== 'string' || root === '') throw new Error('setIsolated needs an absolute directory')
  let info
  try {
    info = await stat(root)
  } catch {
    throw new Error(`directory does not exist: ${root}`)
  }
  if (!info.isDirectory()) throw new Error(`not a directory: ${root}`)

  const marker = join(root, MARKER_NAME)
  const optOut = join(root, OPT_OUT_MARKER_NAME)
  if (!enabled) {
    await rm(marker, { force: true })
    if (isDefault) await writeFile(optOut, OPT_OUT_TEXT, 'utf8')
    return false
  }
  await rm(optOut, { force: true })
  await writeFile(marker, MARKER_TEXT, 'utf8')
  return true
}

/**
 * Every marked directory that is an ancestor of `path`, nearest first.
 * @param roots - candidate marked directories.
 * @param path - absolute directory to test.
 * @returns matching roots in nearest-first order.
 */
export function containingRoots(roots, path) {
  return [...roots]
    .filter(root => sameOrInside(root, path))
    .sort((left, right) => right.length - left.length)
}

/**
 * The nearest marked ancestor of `path`, if any.
 * @param roots - candidate marked directories.
 * @param path - absolute directory to test.
 * @returns the owning marked directory, or undefined.
 */
export function owningRoot(roots, path) {
  return containingRoots(roots, path)[0]
}

/**
 * Allocate one private directory for a session under an isolating directory.
 *
 * The name keeps the `session-<id>` shape: the first eight characters of
 * the session id, with `-2`, `-3`, … on collision.
 * If a collided candidate is completely empty (abandoned draft), it is reused.
 * @param root - isolating directory.
 * @param sessionId - the session's id.
 * @param isDirectoryEmptyFn - optional predicate to check if an existing folder is empty.
 * @param options - optional `canReuse(candidate)` predicate that replaces the
 *   empty-folder check, so a caller can refuse to reuse a folder that belongs
 *   to another session or carries another session's id.
 * @returns the absolute directory path, created on disk.
 */
/** Upper bound on `-N` suffixes tried before allocation gives up. */
const MAX_ALLOCATION_ATTEMPTS = 10_000

export async function allocateSessionDir(root, sessionId, isDirectoryEmptyFn, options = {}) {
  const flattened = String(sessionId).replace(/^session-/, '').replaceAll('-', '')
  const short = flattened.slice(0, 8) === '' ? 'unknown' : flattened.slice(0, 8)
  const canReuse = typeof options?.canReuse === 'function'
    ? options.canReuse
    : (typeof isDirectoryEmptyFn === 'function' ? candidate => isDirectoryEmptyFn(candidate) : undefined)
  for (let attempt = 1; attempt <= MAX_ALLOCATION_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? '' : `-${attempt}`
    const candidate = resolve(join(root, `${SESSION_DIR_PREFIX}${short}${suffix}`))
    try {
      await mkdir(candidate)
      return candidate
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'EEXIST') {
        if (typeof canReuse === 'function') {
          const reusable = await Promise.resolve(canReuse(candidate)).catch(() => false)
          if (reusable === true) return candidate
        }
        continue
      }
      throw error
    }
  }
  throw new Error(`could not allocate a session directory under ${root} after ${MAX_ALLOCATION_ATTEMPTS} attempts`)
}
