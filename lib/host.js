/**
 * Host-compatibility helpers: the Cordis 4 root context, service lookup that
 * works with or without a root context, Workspace directory resolution across
 * the DSH 0.4 environment model, and the Session directory event that differs
 * between DSH releases.
 *
 * DSH 0.3 (Cordis 4) removed `ctx.root` — reading it throws
 * `cannot get property "root" without inject` — and replaced the
 * `working-directory/change` event with `workspace-root/change`, which readers
 * on 0.3 honour while they ignore the older event.
 *
 * DSH 0.4 removed `Workspace.path`: a Workspace owns an environment whose
 * first resource is its main directory. Readers call
 * `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`.
 * @module dsh-scratch-workspace/lib/host
 */

/** Symbol key of the root context in Cordis 4 (`ctx[Context.root]`). */
const ROOT = Symbol.for('cordis.root')

/** Event that records a Session's directory on DSH 0.3 and later. */
export const CWD_EVENT = 'workspace-root/change'

/** Event that recorded it before DSH 0.3; readers on 0.3 ignore it. */
export const LEGACY_CWD_EVENT = 'working-directory/change'

function safe(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** The application's root context, or undefined when the host has none. */
export function rootOf(ctx) {
  return safe(() => ctx?.[ROOT])
}

/**
 * One service by name, preferring the root context's instance.
 * Works with real Cordis contexts and with plain test doubles that only carry
 * the service as a property.
 * @param ctx - Cordis context or test double.
 * @param name - service name.
 * @returns the service, or undefined.
 */
export function serviceOf(ctx, name) {
  const root = rootOf(ctx)
  if (typeof root?.get === 'function') {
    const fromRoot = safe(() => root.get(name, false))
    if (fromRoot !== undefined) return fromRoot
  }
  if (typeof ctx?.get === 'function') {
    const local = safe(() => ctx.get(name, false))
    if (local !== undefined) return local
  }
  return safe(() => ctx?.[name])
}

/**
 * Main directory of one Workspace across DSH releases.
 *
 * DSH 0.4 stores directories in the Workspace's default environment; earlier
 * releases kept `path` on the Workspace (and on its private record). The
 * environment reads first on 0.4 because `path` no longer exists there, while
 * a plain test double may still carry only `path`.
 * @param registry - workspaceRegistry service (or a test double).
 * @param workspace - Workspace entity, or undefined.
 * @returns the main directory, or undefined when it cannot be resolved.
 */
export function workspaceDirectoryOf(registry, workspace) {
  if (workspace === null || typeof workspace !== 'object') return undefined

  const environmentId = safe(() => workspace.defaultEnvironmentId)
  const store = registry?.environments
  if (typeof environmentId === 'string' && environmentId !== '' && store) {
    // Prefer the immutable environment record over `mainDirectory()` so this
    // reader is immune to any transient method override another caller installs
    // on the environment store.
    if (typeof store.get === 'function') {
      const environment = safe(() => store.get(environmentId))
      const directory = safe(() => environment?.resources?.[0]?.path)
      if (typeof directory === 'string' && directory !== '') return directory
    }
    if (typeof store.mainDirectory === 'function') {
      const directory = safe(() => store.mainDirectory(environmentId))
      if (typeof directory === 'string' && directory !== '') return directory
    }
  }

  const direct = safe(() => workspace.path)
  if (typeof direct === 'string' && direct !== '') return direct

  const recorded = safe(() => workspace.record?.path)
  if (typeof recorded === 'string' && recorded !== '') return recorded
  return undefined
}

/**
 * Which directory event this host records. DSH 0.3's working-directory service
 * exposes `host(session)` for `workspace-root/change`; earlier releases do not.
 * @param wd - working-directory service.
 * @returns the event type to append.
 */
export function cwdEventOf(wd) {
  return typeof wd?.host === 'function' ? CWD_EVENT : LEGACY_CWD_EVENT
}

/**
 * Append one directory event, falling back to the other spelling when the host
 * rejects the preferred one. A rejected append changes nothing.
 * @param session - Session to append to.
 * @param cwd - absolute directory.
 * @param wd - working-directory service, used to pick the event type.
 * @returns whether an event was recorded.
 */
export function appendCwd(session, cwd, wd) {
  if (!session || typeof session.append !== 'function') return false
  const preferred = cwdEventOf(wd)
  const order = preferred === CWD_EVENT ? [CWD_EVENT, LEGACY_CWD_EVENT] : [LEGACY_CWD_EVENT, CWD_EVENT]
  for (const type of order) {
    try {
      session.append(type, { cwd })
      return true
    } catch {}
  }
  return false
}

/**
 * The last directory this Session's own log records, in either spelling.
 * Remote-host moves are skipped: only a local directory can be recovered.
 * @param session - Session whose log is read.
 * @returns the recorded directory, or undefined.
 */
export function lastRecordedCwd(session) {
  const events = safe(() => session?.snapshotEvents?.())
  if (events === undefined || events === null || typeof events.length !== 'number') return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== CWD_EVENT && event?.type !== LEGACY_CWD_EVENT) continue
    if (event.type === CWD_EVENT && event.data?.host !== undefined) continue
    const cwd = event?.data?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
  }
  return undefined
}
