import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import { createIsolationState } from '../lib/state.js'
import {
  patchFs,
  patchRegistry,
  patchSessionCreate,
  patchWorkingDirectory,
  renameSessionDirToTitle,
  resolveSessionDir,
} from '../lib/patch.js'
import { cleanOrphans, shortSessionId } from '../lib/gc.js'
import { CWD_EVENT, LEGACY_CWD_EVENT } from '../lib/host.js'
import { interceptOpenInApp, OPEN_IN_APP_OPEN_PATH } from '../lib/web.js'
import { Readable } from 'node:stream'

async function stage() {
  return await mkdtemp(join(tmpdir(), 'dsh-regression-'))
}

const isDir = async (path) => {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

const exists = async (path) => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * A small DSH stand-in. The default imitates DSH 0.3: the directory projection
 * only honours `workspace-root/change`, `workingDirectory.host()` exists, and a
 * Session whose directory vanished makes `ensure` restore the header project or
 * throw. `legacy: true` imitates DSH 0.2, where the event is
 * `working-directory/change` and the newer spelling is rejected.
 */
async function harness(root, { legacy = false } = {}) {
  const workspace = {
    id: 'default-workspace',
    title: 'default-workspace',
    path: root,
    record: { path: root, sessionIds: [] },
  }
  const projection = new Map()
  const sessions = new Map()
  const sessionPaths = new Map()
  const events = []
  const cwdEvent = legacy ? LEGACY_CWD_EVENT : CWD_EVENT

  const makeSession = (id, header) => {
    const log = []
    return {
      id,
      header: Object.freeze({ id, createdAt: Date.now(), isSeeded: false, ...header }),
      snapshotEvents: () => log,
      append(type, data) {
        if (legacy && type === CWD_EVENT) throw new Error(`unknown session event type "${type}"`)
        log.push({ type, data, seq: log.length, time: Date.now() })
        events.push({ id, type, data })
        if (type === cwdEvent) projection.set(id, data.cwd)
      },
    }
  }

  const sessionStore = {
    get: id => sessions.get(id),
    list: () => [...sessions.values()],
  }

  const wd = {
    workingDirectoryProjectionHandle: {
      stateOf: session => projection.get(session.id) ?? session.header.cwd ?? null,
    },
    ...(legacy ? {} : { host: () => undefined }),
    get(session) {
      return projection.get(session.id) ?? session.header.cwd
    },
    async ensure(agent) {
      const session = agent.session
      const current = this.get(session)
      if (await isDir(current)) return current
      const original = session.header.cwd
      if (await isDir(original)) {
        session.append(cwdEvent, { cwd: original })
        return original
      }
      throw new Error(
        `working-directory: directory does not exist: ${JSON.stringify(original)}; `
        + `the current working directory ${JSON.stringify(current)} is also unavailable`,
      )
    },
    async set(agent, path) {
      const session = agent.session
      const current = this.get(session)
      const target = isAbsolute(path) ? path : resolve(join(current, path))
      session.append(cwdEvent, { cwd: target })
      return target
    },
  }

  const registry = {
    get: id => (id === workspace.id ? workspace : undefined),
    list: () => [workspace],
    sessionPaths,
    archivedSessionIds: [],
    rememberSessionPath(id, path) { sessionPaths.set(id, path) },
    host: {
      candidateMatches: (id, path) => sessionPaths.get(id) === path,
      rememberSessionPath(id, path) { sessionPaths.set(id, path) },
    },
  }

  const controller = {
    async create(request) {
      const id = request?.sessionId ?? `session-${randomUUID()}`
      const cwd = workspace.path
      const session = makeSession(id, { cwd })
      sessions.set(id, session)
      projection.set(id, cwd)
      registry.host.rememberSessionPath(id, cwd)
      return { sessionId: id }
    },
    async rename() {},
    async delete() {},
    async list() { return { items: [] } },
    async openWorkspacePath() { return {} },
  }

  const ctx = {
    workspaceRegistry: registry,
    sessionController: controller,
    sessions: sessionStore,
    workingDirectory: wd,
    get(name) {
      if (name === 'workingDirectory') return wd
      if (name === 'sessions') return sessionStore
      return undefined
    },
    logger: { info() {}, warn() {} },
  }

  const iso = createIsolationState(ctx)
  await iso.scanNow()
  const unpatchRegistry = patchRegistry(registry, iso)
  const unpatchCreate = patchSessionCreate(ctx, iso)
  const unpatchWd = patchWorkingDirectory(ctx, iso)

  return {
    workspace,
    ctx,
    iso,
    wd,
    registry,
    controller,
    sessions,
    projection,
    events,
    makeSession,
    cwdEvent,
    dispose() {
      unpatchWd()
      unpatchCreate()
      unpatchRegistry()
      iso.clear()
    },
  }
}

test('a subagent never hijacks the parent session directory (incident replay)', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const created = await h.controller.create({ workspaceId: h.workspace.id })
    const parentId = created.sessionId
    const parent = h.sessions.get(parentId)

    // The parent works in its own directory.
    const parentDir = await h.wd.ensure({ session: parent })
    assert.equal(await isDir(parentDir), true)
    assert.equal(h.iso.ownerSessionOf(parentDir), parentId)
    await writeFile(join(parentDir, 'parent.txt'), 'parent data')

    // The parent gets a title, so its directory is renamed.
    await renameSessionDirToTitle(parentId, '调研并回复 Gist 评论', h.iso, h.registry, h.ctx, parent)
    const renamedParentDir = h.iso.sessionPath(parentId)
    assert.notEqual(renamedParentDir, parentDir)
    assert.equal(await isDir(renamedParentDir), true)
    assert.match(renamedParentDir, new RegExp(`${shortSessionId(parentId)}$`))

    // Two subagents are spawned the way dsh-subagent does it.
    const children = []
    for (let index = 0; index < 2; index += 1) {
      const childId = randomUUID()
      const child = h.makeSession(childId, {
        cwd: parent.header.cwd,
        parentSession: parentId,
        origin: 'subagent',
      })
      h.sessions.set(childId, child)
      const inherited = resolve(await h.wd.ensure({ session: parent }), '.')
      assert.equal(inherited, renamedParentDir)
      const committed = await h.wd.set({ session: child }, inherited)
      assert.equal(committed, renamedParentDir)
      assert.equal(h.iso.sessionPath(childId), undefined)
      children.push({ id: childId, session: child })
    }

    // Both subagents get a title at the same moment, as in the incident.
    for (const child of children) {
      await renameSessionDirToTitle(child.id, 'You are doing web research', h.iso, h.registry, h.ctx, child.session)
    }

    // The parent directory is untouched: same path, same owner, same content.
    assert.equal(h.iso.sessionPath(parentId), renamedParentDir)
    assert.equal(await isDir(renamedParentDir), true)
    assert.equal(h.iso.ownerSessionOf(renamedParentDir), parentId)
    assert.equal(await exists(join(renamedParentDir, 'parent.txt')), true)

    // No directory was created for, or named after, a subagent.
    const entries = await readdir(root)
    for (const child of children) {
      assert.equal(entries.some(name => name.includes(shortSessionId(child.id))), false)
    }

    // Every session still resolves to an existing directory, so bash can spawn.
    for (const session of [parent, ...children.map(child => child.session)]) {
      const cwd = await h.wd.ensure({ session })
      assert.equal(cwd, renamedParentDir)
      assert.equal(await isDir(cwd), true, `cwd for ${session.id} must exist`)
    }

    // A later parent rename moves the directory and the subagents follow it.
    await renameSessionDirToTitle(parentId, '第二个标题', h.iso, h.registry, h.ctx, parent)
    const movedParentDir = h.iso.sessionPath(parentId)
    assert.notEqual(movedParentDir, renamedParentDir)
    assert.equal(await isDir(movedParentDir), true)
    assert.equal(await exists(join(movedParentDir, 'parent.txt')), true)
    for (const child of children) {
      const cwd = await h.wd.ensure({ session: child.session })
      assert.equal(cwd, movedParentDir)
      assert.equal(await isDir(cwd), true)
    }
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a session written before DSH 0.3 recovers the directory its log records', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const sessionId = 'session-d1f73ff3-26db-4c65-add4-8df9773af529'
    const short = shortSessionId(sessionId)
    const realDir = join(root, `session-接手对话并执行查询-${short}`)
    await mkdir(realDir)
    await writeFile(join(realDir, 'work.txt'), 'kept')

    // The header names a directory the plugin renamed away, and the log only
    // carries the event DSH 0.3 no longer reads.
    const session = h.makeSession(sessionId, { cwd: join(root, 'session-ac72c1a8') })
    h.sessions.set(sessionId, session)
    session.append(LEGACY_CWD_EVENT, { cwd: join(root, `session-${short}`) })
    session.append(LEGACY_CWD_EVENT, { cwd: realDir })

    // Cold start: the isolation state knows nothing.
    assert.equal(h.iso.sessionPath(sessionId), undefined)

    const recovered = await h.wd.ensure({ session })
    assert.equal(recovered, realDir)
    assert.equal(await isDir(recovered), true)
    assert.equal(await exists(join(realDir, 'work.txt')), true)
    assert.equal(h.iso.sessionPath(sessionId), realDir)
    // The recovery is recorded with the event this host reads.
    assert.equal(h.projection.get(sessionId), realDir)
    assert.equal(h.events.some(entry => entry.id === sessionId && entry.type === CWD_EVENT), true)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a legacy session with no recorded directory falls back to its short id', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const sessionId = 'session-0badc0de-1111-2222-3333-444455556666'
    const short = shortSessionId(sessionId)
    const realDir = join(root, `session-历史标题-${short}`)
    await mkdir(realDir)

    const session = h.makeSession(sessionId, { cwd: join(root, 'session-missing') })
    h.sessions.set(sessionId, session)

    const recovered = await h.wd.ensure({ session })
    assert.equal(recovered, realDir)
    assert.equal(h.iso.sessionPath(sessionId), realDir)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a legacy session with nothing on disk gets a fresh directory', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const sessionId = 'session-55667788-99aa-bbcc-ddee-ff0011223344'
    const session = h.makeSession(sessionId, { cwd: join(root, 'session-missing') })
    h.sessions.set(sessionId, session)

    const recovered = await h.wd.ensure({ session })
    assert.equal(recovered, join(root, `session-${shortSessionId(sessionId)}`))
    assert.equal(await isDir(recovered), true)
    assert.equal(h.iso.sessionPath(sessionId), recovered)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a legacy subagent follows the directory its parent recovers', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const parentId = 'session-77b0019b-e7a2-4b13-96a6-39751c92c8f6'
    const parentDir = join(root, `session-调研并回复-Gist-评论-${shortSessionId(parentId)}`)
    await mkdir(parentDir)

    const parent = h.makeSession(parentId, { cwd: join(root, 'session-2e13d60c') })
    h.sessions.set(parentId, parent)
    parent.append(LEGACY_CWD_EVENT, { cwd: parentDir })

    const childId = 'd867a7d6-5817-4642-9a91-58f78887eaf7'
    const child = h.makeSession(childId, {
      cwd: parent.header.cwd,
      parentSession: parentId,
      origin: 'subagent',
    })
    h.sessions.set(childId, child)

    const inherited = await h.wd.ensure({ session: child })
    assert.equal(inherited, parentDir)
    // The child never claims the parent's directory.
    assert.equal(h.iso.sessionPath(childId), undefined)
    assert.equal(h.iso.ownerSessionOf(parentDir), parentId)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a Host move wins over the directory the plugin recorded', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const sessionId = 'session-33445566-7788-99aa-bbcc-ddeeff001122'
    const recordedDir = join(root, `session-${shortSessionId(sessionId)}`)
    const movedDir = join(root, 'moved-by-host')
    await mkdir(recordedDir)
    await mkdir(movedDir)
    h.iso.recordSessionPath(sessionId, recordedDir)

    const session = h.makeSession(sessionId, { cwd: recordedDir })
    h.sessions.set(sessionId, session)
    session.append(CWD_EVENT, { cwd: movedDir })

    const current = await h.wd.ensure({ session })
    assert.equal(current, movedDir)
    assert.equal(h.iso.sessionPath(sessionId), movedDir)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a DSH 0.2 host keeps receiving the legacy directory event', async () => {
  const root = await stage()
  const h = await harness(root, { legacy: true })
  try {
    const created = await h.controller.create({ workspaceId: h.workspace.id })
    const sessionId = created.sessionId
    const session = h.sessions.get(sessionId)

    await renameSessionDirToTitle(sessionId, '旧版主机', h.iso, h.registry, h.ctx, session)
    const renamed = h.iso.sessionPath(sessionId)
    assert.notEqual(renamed, undefined)
    assert.equal(await isDir(renamed), true)
    assert.equal(h.events.some(entry => entry.id === sessionId && entry.type === LEGACY_CWD_EVENT), true)
    assert.equal(h.events.some(entry => entry.id === sessionId && entry.type === CWD_EVENT), false)

    // The projection of a 0.2 host follows the legacy event.
    assert.equal(h.projection.get(sessionId), renamed)
    assert.equal(await h.wd.ensure({ session }), renamed)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveSessionDir refuses a directory owned by another session', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const parentId = 'session-77b0019b-e7a2-4b13-96a6-39751c92c8f6'
    const parentDir = join(root, `session-${shortSessionId(parentId)}`)
    await mkdir(parentDir)
    h.iso.recordSessionPath(parentId, parentDir)

    const childId = 'd867a7d6-5817-4642-9a91-58f78887eaf7'
    const child = h.makeSession(childId, { cwd: parentDir, parentSession: parentId, origin: 'subagent' })
    h.sessions.set(childId, child)
    h.projection.set(childId, parentDir)

    // The child's live working directory is the parent's directory: never adopt it.
    const resolved = await resolveSessionDir(undefined, { sessionId: childId, iso: h.iso, ctx: h.ctx })
    assert.equal(resolved, undefined)
    assert.equal(h.iso.sessionPath(childId), undefined)
    assert.equal(h.iso.ownerSessionOf(parentDir), parentId)

    // A stale path of the parent resolves to the parent's directory only.
    const stale = join(root, 'session-2e13d60c')
    assert.equal(await resolveSessionDir(stale, { sessionId: parentId, iso: h.iso, ctx: h.ctx }), parentDir)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveSessionDir recovers a legacy session from its own log', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const sessionId = 'session-13ee64c7-383c-48c5-9de6-da2e3bc05046'
    const realDir = join(root, `session-旧会话-${shortSessionId(sessionId)}`)
    await mkdir(realDir)
    const session = h.makeSession(sessionId, { cwd: join(root, 'session-gone') })
    h.sessions.set(sessionId, session)
    session.append(LEGACY_CWD_EVENT, { cwd: realDir })

    const resolved = await resolveSessionDir(join(root, 'session-gone'), {
      sessionId,
      iso: h.iso,
      ctx: h.ctx,
    })
    assert.equal(resolved, realDir)
    assert.equal(h.iso.sessionPath(sessionId), realDir)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('renameSessionDirToTitle never moves a directory named after another session', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const parentId = 'session-11223344-5566-7788-99aa-bbccddeeff00'
    const parentDir = join(root, `session-${shortSessionId(parentId)}`)
    await mkdir(parentDir)
    await writeFile(join(parentDir, 'keep.txt'), 'keep')

    const childId = '99887766-5544-3322-1100-aabbccddeeff'
    const child = h.makeSession(childId, { cwd: parentDir, parentSession: parentId, origin: 'subagent' })
    h.sessions.set(childId, child)
    h.projection.set(childId, parentDir)

    await renameSessionDirToTitle(childId, 'You are doing web research', h.iso, h.registry, h.ctx, child)

    // Nothing moved: the directory still exists under the parent's name.
    assert.equal(await isDir(parentDir), true)
    assert.equal(await exists(join(parentDir, 'keep.txt')), true)
    const entries = await readdir(root)
    assert.equal(entries.some(name => name.includes(shortSessionId(childId))), false)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('an explicit cd into another session directory stays respected', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const parentId = 'session-33445566-7788-99aa-bbcc-ddeeff001122'
    const parentDir = join(root, `session-${shortSessionId(parentId)}`)
    await mkdir(parentDir)
    h.iso.recordSessionPath(parentId, parentDir)
    const parent = h.makeSession(parentId, { cwd: parentDir })
    h.sessions.set(parentId, parent)

    const childId = '77665544-3322-1100-9988-776655443322'
    const child = h.makeSession(childId, { cwd: parentDir, parentSession: parentId, origin: 'subagent' })
    h.sessions.set(childId, child)

    const moved = await h.wd.set({ session: child }, parentDir)
    assert.equal(moved, parentDir)
    assert.equal(h.iso.sessionPath(childId), undefined)

    // A later title still leaves the parent's directory alone.
    await renameSessionDirToTitle(childId, 'Research', h.iso, h.registry, h.ctx, child)
    assert.equal(await isDir(parentDir), true)
    assert.equal(h.iso.ownerSessionOf(parentDir), parentId)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('patched ensure never returns a missing directory', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const created = await h.controller.create({ workspaceId: h.workspace.id })
    const sessionId = created.sessionId
    const session = h.sessions.get(sessionId)
    const dir = await h.wd.ensure({ session })
    assert.equal(await isDir(dir), true)

    // The directory disappears (external delete, GC, rename race).
    await rm(dir, { recursive: true, force: true })
    assert.equal(await isDir(dir), false)

    const recovered = await h.wd.ensure({ session })
    assert.equal(recovered, dir)
    assert.equal(await isDir(recovered), true)
    assert.equal(h.wd.get(session), dir)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('patched ensure falls back to the host when the directory cannot be recreated', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const sessionId = 'session-55667788-99aa-bbcc-ddee-ff0011223344'
    const blocked = join(root, 'blocker')
    await writeFile(blocked, 'not a directory')
    const dead = join(blocked, `session-${shortSessionId(sessionId)}`)
    h.iso.recordSessionPath(sessionId, dead)

    const fallback = join(root, 'fallback-root')
    await mkdir(fallback)
    const session = h.makeSession(sessionId, { cwd: fallback })
    h.sessions.set(sessionId, session)
    h.projection.set(sessionId, dead)

    const result = await h.wd.ensure({ session })
    assert.notEqual(result, dead)
    assert.equal(await isDir(result), true)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('rename records stay scoped to their own session', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const idA = 'session-aaaaaaaa-1111-2222-3333-444444444444'
    const idB = 'session-bbbbbbbb-1111-2222-3333-444444444444'
    const dirA = join(root, `session-${shortSessionId(idA)}`)
    await mkdir(dirA)
    h.iso.recordSessionPath(idA, dirA)

    const sessionA = h.makeSession(idA, { cwd: dirA })
    h.sessions.set(idA, sessionA)
    await renameSessionDirToTitle(idA, 'Alpha', h.iso, h.registry, h.ctx, sessionA)
    const renamed = h.iso.sessionPath(idA)
    assert.notEqual(renamed, dirA)

    // Session A follows its own rename; session B never does.
    assert.equal(h.iso.rewritePath(dirA, idA), renamed)
    assert.equal(h.iso.rewritePath(dirA, idB), dirA)
    // Unscoped rewriting only follows directories nobody owns any more.
    assert.equal(h.iso.rewritePath(dirA), renamed)

    // A live directory is never rewritten.
    h.iso.recordSessionPath(idB, dirA)
    assert.equal(h.iso.rewritePath(dirA), dirA)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanOrphans never removes a directory a live session owns', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const liveId = 'session-cccccccc-1111-2222-3333-444444444444'
    const liveDir = join(root, `session-${shortSessionId(liveId)}`)
    await mkdir(liveDir)
    h.iso.recordSessionPath(liveId, liveDir)

    const freshUnknown = join(root, 'session-12345678')
    await mkdir(freshUnknown)

    // Within the grace period nothing is reclaimed, and a live directory is
    // never reclaimed at all — not even an hour later.
    const first = await cleanOrphans({
      roots: [root],
      knownSessionIds: new Set(),
      liveDirs: new Set(h.iso.liveDirs()),
      now: Date.now(),
    })
    assert.equal(await isDir(liveDir), true)
    assert.equal(await isDir(freshUnknown), true)
    assert.equal(first.length, 0)

    const second = await cleanOrphans({
      roots: [root],
      knownSessionIds: new Set(),
      liveDirs: new Set(h.iso.liveDirs()),
      now: Date.now() + 60 * 60 * 1000,
    })
    assert.equal(await isDir(liveDir), true)
    assert.equal(second.some(entry => entry.path === liveDir), false)
    // The unknown directory is only reclaimed after the grace period.
    assert.equal(await isDir(freshUnknown), false)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('concurrent creates in one Workspace each get their own directory', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const [first, second] = await Promise.all([
      h.controller.create({ workspaceId: h.workspace.id }),
      h.controller.create({ workspaceId: h.workspace.id }),
    ])

    const dirA = h.iso.sessionPath(first.sessionId)
    const dirB = h.iso.sessionPath(second.sessionId)
    assert.notEqual(dirA, dirB)
    assert.equal(await isDir(dirA), true)
    assert.equal(await isDir(dirB), true)

    // The Workspace entity is back to its real path after both redirects.
    assert.equal(h.workspace.path, root)
    assert.equal(h.workspace.record.path, root)

    // Both sessions keep an existing working directory.
    for (const id of [first.sessionId, second.sessionId]) {
      const cwd = await h.wd.ensure({ session: h.sessions.get(id) })
      assert.equal(await isDir(cwd), true)
    }
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a created session records its real directory even when the header keeps the allocated name', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const created = await h.controller.create({ workspaceId: h.workspace.id })
    const sessionId = created.sessionId
    const session = h.sessions.get(sessionId)
    const dir = h.iso.sessionPath(sessionId)

    assert.equal(await isDir(dir), true)
    assert.match(dir, new RegExp(`${shortSessionId(sessionId)}$`))
    // The header still names the allocated directory, which was renamed away.
    assert.notEqual(session.header.cwd, dir)
    // The projection points at the directory that exists.
    assert.equal(h.projection.get(sessionId), dir)
    assert.equal(await h.wd.ensure({ session }), dir)
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('the open-in-app interceptor forwards the authenticated peer', async () => {
  const root = await stage()
  try {
    const titledFolder = join(root, 'session-联网切换与依赖更新-f2c3b89c')
    await mkdir(titledFolder, { recursive: true })
    const staleCwd = join(root, 'session-94dd46d5')

    const iso = {
      sessionPath: () => undefined,
      roots: () => [root],
      ownerOf: () => root,
      rewritePath: p => p,
      recordSessionPath: () => {},
      recordRename: () => {},
    }
    const sessionId = 'session-f2c3b89c-de5f-4067-8f8a-f6f4d8a442f4'
    const ctx = { sessions: { list: () => [{ id: sessionId, header: { cwd: staleCwd } }] } }

    // A DSH 0.3 handler: it refuses without an owner peer and reads the body.
    let seenPeer
    let parsedBody = null
    const originalHandler = async (req, res, peer) => {
      seenPeer = peer
      if (peer?.principal?.kind !== 'owner') {
        res.statusCode = 403
        res.end()
        return
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.statusCode = 200
      res.end()
    }

    const routes = new Map()
    const fakeWebServer = {
      exact: routes,
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    }
    fakeWebServer.register({ kind: 'exact', path: OPEN_IN_APP_OPEN_PATH, handler: originalHandler })

    const unpatch = interceptOpenInApp(fakeWebServer, iso, ctx)
    const handler = fakeWebServer.exact.get(OPEN_IN_APP_OPEN_PATH).handler

    const reqBody = Buffer.from(JSON.stringify({ app: 'finder', path: staleCwd }))
    const req = Object.assign(Readable.from([reqBody]), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(reqBody.length),
      },
    })
    const res = { statusCode: 0, end() {} }
    const peer = { principal: { kind: 'owner' } }

    await handler(req, res, peer)

    // The peer reached the host handler, so it did not refuse the request.
    assert.equal(seenPeer, peer)
    assert.equal(res.statusCode, 200)
    // And the stale path was still rewritten to the directory that exists.
    assert.ok(parsedBody)
    assert.equal(parsedBody.app, 'finder')
    assert.equal(parsedBody.path, titledFolder)

    unpatch()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('patchFs only rewrites paths no live session owns', async () => {
  const root = await stage()
  const h = await harness(root)
  try {
    const id = 'session-dddddddd-1111-2222-3333-444444444444'
    const dir = join(root, `session-${shortSessionId(id)}`)
    await mkdir(dir)
    h.iso.recordSessionPath(id, dir)

    const fakeFs = {
      async resolve(path) {
        return { path }
      },
    }
    const ctx = { get: name => (name === 'fs' ? fakeFs : undefined) }
    const unpatch = patchFs(ctx, h.iso)

    // A live directory is passed through untouched.
    assert.equal((await fakeFs.resolve(join(dir, 'file.txt'))).path, join(dir, 'file.txt'))

    // After a rename the stale path follows the new directory.
    const renamed = join(root, `session-New-${shortSessionId(id)}`)
    await mkdir(renamed)
    h.iso.recordRename(dir, renamed, id)
    h.iso.recordSessionPath(id, renamed)
    assert.equal(
      (await fakeFs.resolve(join(dir, 'file.txt'))).path,
      join(renamed, 'file.txt'),
    )

    unpatch()
  } finally {
    h.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
