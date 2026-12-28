import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIsolationState } from '../lib/state.js'
import { MARKER_NAME, OPT_OUT_MARKER_NAME } from '../lib/isolate.js'
import {
  cleanEmptySessionDir,
  isolatedSessionsApi,
  patchRegistry,
  patchSessionCreate,
  patchWorkingDirectory,
  renameSessionDirToTitle,
} from '../lib/patch.js'
import { shortSessionId } from '../lib/gc.js'

async function stage() {
  return await mkdtemp(join(tmpdir(), 'dsh-04-'))
}

const isDir = path => stat(path).then(info => info.isDirectory(), () => false)
const exists = path => stat(path).then(() => true, () => false)

/**
 * A DSH 0.4-shaped host: Workspaces have no `path`, directories live in the
 * default environment, and the registry owns session lifecycle methods.
 */
async function host04() {
  const root = await stage()
  const defaultDir = join(root, 'default-workspace')
  const demoDir = join(root, 'demo')
  const otherDir = join(root, 'other')
  await mkdir(defaultDir)
  await mkdir(demoDir)
  await mkdir(otherDir)
  await writeFile(join(demoDir, MARKER_NAME), '# isolate this workspace\n')

  const directories = new Map([
    ['env-default', defaultDir],
    ['env-demo', demoDir],
    ['env-other', otherDir],
  ])
  class FakeEnvironmentStore {
    get(id) {
      if (!directories.has(id)) return undefined
      return {
        id,
        resources: [{ kind: 'dir', path: directories.get(id) }],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
    }

    mainDirectory(id) {
      if (!directories.has(id)) throw new Error(`unknown environment ${id}`)
      return directories.get(id)
    }

    async setResources() {
      throw new Error('durable environment records must not be rewritten by isolation')
    }
  }
  const environmentStore = new FakeEnvironmentStore()

  const sessions = new Map()
  const createdRequests = []
  const hooks = {}
  const feedPaths = []
  const workspaces = new Map()
  const def = {
    id: 'ws-default',
    title: 'default-workspace',
    defaultEnvironmentId: 'env-default',
    sessionIds: [],
    async attachSession(id) {
      this.sessionIds.push(id)
      feedPaths.push(environmentStore.mainDirectory(this.defaultEnvironmentId))
      await hooks.onWorkspaceChanged?.(this, id)
    },
  }
  const demo = {
    id: 'ws-demo',
    title: 'demo',
    defaultEnvironmentId: 'env-demo',
    sessionIds: [],
    async attachSession(id) {
      this.sessionIds.push(id)
      feedPaths.push(environmentStore.mainDirectory(this.defaultEnvironmentId))
      await hooks.onWorkspaceChanged?.(this, id)
    },
  }
  const other = {
    id: 'ws-other',
    title: 'other',
    defaultEnvironmentId: 'env-other',
    sessionIds: [],
    async attachSession(id) {
      this.sessionIds.push(id)
      feedPaths.push(environmentStore.mainDirectory(this.defaultEnvironmentId))
      await hooks.onWorkspaceChanged?.(this, id)
    },
  }
  for (const workspace of [def, demo, other]) workspaces.set(workspace.id, workspace)

  class FakeRegistry {
    constructor() {
      this.state = { defaultWorkspaceId: def.id }
      this.global = { get: () => ({ defaultWorkspaceId: def.id }) }
      this.environments = environmentStore
      this.archivedSessionIds = []
      this.lifecycleCalls = []
    }

    list() { return [def, demo, other] }

    get(id) { return workspaces.get(id) }

    async archiveSession(id) {
      this.lifecycleCalls.push(['archiveSession', id])
    }

    async archiveAllSessions(workspaceId) {
      this.lifecycleCalls.push(['archiveAllSessions', workspaceId])
      return ['session-aaaa1111-1111-1111-1111-111111111111']
    }

    async deleteSession(id) {
      this.lifecycleCalls.push(['deleteSession', id])
      return ['session-bbbb2222-2222-2222-2222-222222222222']
    }
  }

  const registry = new FakeRegistry()

  // 0.4 session.create resolves the Workspace's cwd from its default
  // environment and attaches the new Session to the Workspace by id.
  const sessionController = {
    async create(request) {
      createdRequests.push(request)
      const workspace = request.workspaceId === undefined ? undefined : registry.get(request.workspaceId)
      const cwd = request.cwd ?? (workspace === undefined ? root : registry.environments.mainDirectory(workspace.defaultEnvironmentId))
      const sessionId = request.sessionId ?? `session-${randomUUID()}`
      const session = {
        id: sessionId,
        header: { id: sessionId, cwd },
        snapshotEvents: () => [],
        append() {},
      }
      sessions.set(sessionId, session)
      if (workspace !== undefined) await workspace.attachSession(sessionId)
      await hooks.onCreated?.(session)
      return { sessionId }
    },
    async list() { return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.header.cwd })) } },
    listState: { async list() { return [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.header.cwd })) } },
    async rename() {},
  }

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionController') return sessionController
      if (name === 'sessions') {
        return {
          get: id => sessions.get(id),
          list: () => [...sessions.values()],
        }
      }
      if (name === 'agents') return { get: () => undefined, list: () => [] }
      if (name === 'workingDirectory') return hooks.workingDirectory
      return undefined
    },
  }

  const iso = createIsolationState(ctx)
  // Simulate the plugin's installed create/working-directory hooks.
  iso.setCreateHookReady(true)
  iso.setWorkingDirectoryHookReady(true)
  await iso.scan()

  return {
    root, defaultDir, demoDir, otherDir, directories, environmentStore,
    sessions, createdRequests, hooks, feedPaths, registry, sessionController, ctx, iso,
    async dispose() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('DSH 0.4: isolation scans environment directories and default workspace id', async () => {
  const h = await host04()
  try {
    assert.deepEqual([...h.iso.roots()].sort(), [h.defaultDir, h.demoDir].sort())
    assert.equal(h.iso.workspaceRoot('ws-demo'), h.demoDir)
    assert.equal(h.iso.workspaceRoot('ws-default'), h.defaultDir)
    assert.equal(h.iso.workspaceRoot('ws-other'), undefined)
    assert.equal(h.iso.defaultPath(), h.defaultDir)
    assert.equal(h.iso.directoryOf('ws-demo'), h.demoDir)
    // The public DomainGlobal handle is enough when the private state field is
    // absent or changes shape.
    h.registry.state = undefined
    await h.iso.scan()
    assert.equal(h.iso.defaultPath(), h.defaultDir)
    assert.equal(h.iso.workspaceRoot('ws-default'), h.defaultDir)

    const api = isolatedSessionsApi(h.ctx, h.iso)
    assert.deepEqual(api.workspacePaths().sort(), [h.defaultDir, h.demoDir, h.otherDir].sort())
    assert.equal(api.isIsolated('ws-demo'), true)
    assert.equal(api.isIsolated('ws-other'), false)

    // Opt-out marker on the default workspace must survive a fresh scan.
    await writeFile(join(h.defaultDir, OPT_OUT_MARKER_NAME), '# off\n')
    await h.iso.scan()
    assert.equal(h.iso.roots().includes(h.defaultDir), false)
  } finally {
    await h.dispose()
  }
})

test('DSH 0.4: create isolation keeps workspace attach and restores the environment directory', async () => {
  const h = await host04()
  try {
    const unpatch = patchSessionCreate(h.ctx, h.iso)

    const first = await h.sessionController.create({ workspaceId: 'ws-demo' })
    const firstDir = h.iso.sessionPath(first.sessionId)
    assert.equal(firstDir, join(h.demoDir, `session-${shortSessionId(first.sessionId)}`))
    assert.equal(await isDir(firstDir), true)
    // The 0.4 path creates the Session through the public `cwd` branch with an
    // explicit id, then attaches it to the Workspace by id.
    assert.equal(firstDir, h.sessions.get(first.sessionId).header.cwd)
    assert.equal(h.createdRequests.at(-1).workspaceId, undefined)
    assert.equal(h.createdRequests.at(-1).cwd, firstDir)
    assert.equal(h.createdRequests.at(-1).sessionId, first.sessionId)
    assert.equal(h.iso.isVerifiedPath(h.demoDir), true)
    assert.equal(h.demoDir !== firstDir, true)
    assert.deepEqual(h.registry.get('ws-demo').sessionIds, [first.sessionId])
    // The temporary override is gone after create, and the durable record was
    // never rewritten.
    assert.equal(h.environmentStore.mainDirectory('env-demo'), h.demoDir)
    assert.equal(h.environmentStore.mainDirectory('env-default'), h.defaultDir)
    assert.ok(h.feedPaths.every(path => path === h.demoDir), 'Workspace feed must never observe a session directory')

    // A workspace-domain write during create can schedule iso.scan() before
    // the temporary environment override is restored. That scan must not drop
    // the isolating workspace root.
    h.hooks.onCreated = async () => { await h.iso.scan() }
    h.hooks.onWorkspaceChanged = async () => { await h.iso.scan() }
    const duringScan = await h.sessionController.create({ workspaceId: 'ws-demo' })
    assert.equal(h.iso.workspaceRoot('ws-demo'), h.demoDir)
    assert.equal(h.iso.roots().includes(h.demoDir), true)
    assert.equal(await isDir(h.iso.sessionPath(duringScan.sessionId)), true)
    h.hooks.onCreated = undefined
    h.hooks.onWorkspaceChanged = undefined
    assert.equal(h.environmentStore.mainDirectory('env-demo'), h.demoDir)

    const second = await h.sessionController.create({ workspaceId: 'ws-demo' })
    const secondDir = h.iso.sessionPath(second.sessionId)
    assert.notEqual(firstDir, secondDir)
    assert.equal(await isDir(secondDir), true)
    assert.equal(h.registry.get('ws-demo').sessionIds.length, 3)
    assert.equal(h.environmentStore.mainDirectory('env-demo'), h.demoDir)

    // A blank session minted under the Workspace root is dropped instead of
    // being reused with a conflicting cwd; a fresh session id is minted.
    const blank = {
      id: 'session-existing-blank',
      header: { id: 'session-existing-blank', cwd: h.demoDir },
      snapshotEvents: () => [],
      append() {},
    }
    h.sessions.set(blank.id, blank)
    const third = await h.sessionController.create({ workspaceId: 'ws-demo', sessionId: blank.id })
    assert.notEqual(third.sessionId, blank.id)
    assert.equal(h.createdRequests.at(-1).sessionId, third.sessionId)
    assert.equal(h.createdRequests.at(-1).cwd, h.iso.sessionPath(third.sessionId))
    assert.equal(h.iso.sessionPath(third.sessionId) !== undefined, true)
    assert.equal(await isDir(h.iso.sessionPath(third.sessionId)), true)

    // Non-isolating workspaces keep the host's create request untouched.
    const before = h.createdRequests.length
    await h.sessionController.create({ workspaceId: 'ws-other' })
    const otherRequest = h.createdRequests[before]
    assert.equal(otherRequest.workspaceId, 'ws-other')
    assert.equal(otherRequest.sessionId, undefined)

    unpatch()
    // The environment store method is restored to its original own property.
    assert.equal(h.environmentStore.mainDirectory('env-demo'), h.demoDir)
    assert.equal(h.environmentStore.mainDirectory('env-default'), h.defaultDir)
  } finally {
    await h.dispose()
  }
})

test('DSH 0.4: disabling isolation during an in-flight create only touches the workspace root', async () => {
  const h = await host04()
  try {
    const api = isolatedSessionsApi(h.ctx, h.iso)
    const unpatch = patchSessionCreate(h.ctx, h.iso)

    h.hooks.onCreated = async () => { await api.setIsolated('ws-demo', false) }
    const first = await h.sessionController.create({ workspaceId: 'ws-demo' })
    const firstDir = h.iso.sessionPath(first.sessionId)
    assert.equal(await isDir(firstDir), true)
    // No marker may ever land inside the session directory.
    assert.equal(await exists(join(firstDir, MARKER_NAME)), false)
    assert.equal(await exists(join(firstDir, OPT_OUT_MARKER_NAME)), false)
    assert.equal(await exists(join(h.demoDir, MARKER_NAME)), false)
    assert.equal(api.isIsolated('ws-demo'), false)
    assert.equal(h.iso.workspaceRoot('ws-demo'), undefined)
    assert.equal(h.iso.isVerifiedPath(h.demoDir), false)
    assert.ok(h.feedPaths.every(path => path === h.demoDir))
    assert.equal(h.iso.roots().some(path => path.includes('session-')), false)

    h.hooks.onCreated = undefined
    h.hooks.onWorkspaceChanged = async () => { await h.iso.scan() }
    const second = await h.sessionController.create({ workspaceId: 'ws-demo' })
    assert.equal(h.sessions.get(second.sessionId).header.cwd, h.demoDir)
    assert.equal(h.iso.sessionPath(second.sessionId), undefined)
    assert.ok(h.feedPaths.every(path => path === h.demoDir))
    assert.equal(h.iso.roots().some(path => path.includes('session-')), false)
    unpatch()
  } finally {
    await h.dispose()
  }
})

test('DSH 0.4: scans overlapping a redirect window never commit stale roots and endRedirect rescans', async () => {
  const h = await host04()
  try {
    assert.equal(h.iso.roots().includes(h.demoDir), true)
    h.iso.beginRedirect?.()
    await rm(join(h.demoDir, MARKER_NAME), { force: true })

    // A scan while a redirect is open must not change the committed roots.
    const during = await h.iso.scanNow()
    assert.equal(during.includes(h.demoDir), true)
    await h.iso.scan()
    assert.equal(h.iso.roots().includes(h.demoDir), true)

    // Ending the window schedules the authoritative rescan, which now sees the
    // marker removal and drops the root.
    h.iso.endRedirect?.()
    await h.iso.scan()
    assert.equal(h.iso.roots().includes(h.demoDir), false)
    assert.equal(h.iso.roots().some(path => path.includes('session-')), false)
  } finally {
    await h.dispose()
  }
})

test('DSH 0.4: a former isolated root still owns, renames and cleans its tracked sessions after an environment edit', async () => {
  const h = await host04()
  try {
    const unpatch = patchSessionCreate(h.ctx, h.iso)
    const created = await h.sessionController.create({ workspaceId: 'ws-demo' })
    const sessionId = created.sessionId
    const oldDir = h.iso.sessionPath(sessionId)
    assert.equal(await isDir(oldDir), true)

    // The user edits the Workspace's environment to point somewhere else.
    const movedRoot = join(h.root, 'demo-moved')
    await mkdir(movedRoot)
    await writeFile(join(movedRoot, MARKER_NAME), '# isolate\n')
    h.directories.set('env-demo', movedRoot)
    await h.iso.scan()
    assert.equal(h.iso.roots().includes(movedRoot), true)
    assert.equal(h.iso.roots().includes(h.demoDir), false)
    assert.equal(h.iso.ownerOf(oldDir), h.demoDir)
    assert.equal(h.iso.retiredRoots().includes(h.demoDir), true)
    assert.equal(h.iso.gcRoots().includes(h.demoDir), true)

    const session = h.sessions.get(sessionId)
    await renameSessionDirToTitle(sessionId, '迁移后改名', h.iso, h.registry, h.ctx, session)
    const renamed = h.iso.sessionPath(sessionId)
    assert.equal(await isDir(renamed), true)
    assert.equal(renamed.includes('session-迁移后改名-'), true)
    await cleanEmptySessionDir(sessionId, h.iso, h.registry)
    assert.equal(await isDir(renamed), false)
    assert.equal(h.iso.retiredRoots().includes(h.demoDir), false)
    unpatch()
  } finally {
    await h.dispose()
  }
})

test('DSH 0.4: verification requires the effective working directory to equal the isolated directory', async () => {
  const h = await host04()
  try {
    const unpatch = patchSessionCreate(h.ctx, h.iso)
    h.hooks.workingDirectory = { get: () => h.demoDir }
    const wrong = await h.sessionController.create({ workspaceId: 'ws-demo' })
    assert.equal(h.sessions.get(wrong.sessionId).header.cwd, h.iso.sessionPath(wrong.sessionId))
    assert.equal(h.iso.isVerifiedPath(h.demoDir), false, 'a workingDirectory.get mismatch must never verify the root')

    h.hooks.workingDirectory = { get: session => session.header.cwd }
    const good = await h.sessionController.create({ workspaceId: 'ws-demo' })
    assert.equal(h.sessions.get(good.sessionId).header.cwd, h.iso.sessionPath(good.sessionId))
    assert.equal(h.iso.isVerifiedPath(h.demoDir), true)
    unpatch()
  } finally {
    await h.dispose()
  }
})

test('DSH 0.4: archive and delete lifecycle methods clean empty session directories', async () => {
  const root = await stage()
  try {
    const dirs = [
      ['session-aaaa1111-1111-1111-1111-111111111111', 'session-aaaa1111'],
      ['session-bbbb2222-2222-2222-2222-222222222222', 'session-bbbb2222'],
      ['session-cccc3333-3333-3333-3333-333333333333', 'session-cccc3333'],
    ]
    for (const [, name] of dirs) await mkdir(join(root, name))

    class Registry {
      async archiveSession() {}
      async archiveAllSessions() { return ['session-aaaa1111-1111-1111-1111-111111111111'] }
      async deleteSession() { return ['session-bbbb2222-2222-2222-2222-222222222222'] }
    }
    const registry = new Registry()
    const originalArchive = Registry.prototype.archiveSession
    const originalArchiveAll = Registry.prototype.archiveAllSessions
    const originalDelete = Registry.prototype.deleteSession

    const iso = {
      roots: () => [root],
      ownerOf: path => (path.startsWith(root) ? root : undefined),
      sessionPath: () => undefined,
      sessionIds: () => [],
      ownerSessionOf: () => undefined,
      forgetSession: () => {},
      clearStale: () => {},
    }

    const unpatch = patchRegistry(registry, iso)
    await registry.archiveSession('session-cccc3333-3333-3333-3333-333333333333')
    assert.equal(await isDir(join(root, 'session-cccc3333')), false)
    await registry.archiveAllSessions('ws-demo')
    assert.equal(await isDir(join(root, 'session-aaaa1111')), false)
    await registry.deleteSession('session-bbbb2222-2222-2222-2222-222222222222')
    assert.equal(await isDir(join(root, 'session-bbbb2222')), false)

    unpatch()
    assert.equal(Registry.prototype.archiveSession, originalArchive)
    assert.equal(Registry.prototype.archiveAllSessions, originalArchiveAll)
    assert.equal(Registry.prototype.deleteSession, originalDelete)
    assert.equal(Object.prototype.hasOwnProperty.call(registry, 'archiveSession'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DSH 0.4: workingDirectory.set forwards the execution host and stops projecting an old owner mapping', async () => {
  const root = await stage()
  try {
    const ownDir = join(root, 'session-12345678')
    const otherDir = join(root, 'moved-by-host')
    await mkdir(ownDir)
    await mkdir(otherDir)

    const sessionId = 'session-12345678-1111-2222-3333-444444444444'
    let mapped = ownDir
    const forgotten = []
    const iso = {
      sessionPath: id => (id === sessionId ? mapped : undefined),
      recordSessionPath: (id, path) => { if (id === sessionId) mapped = path },
      clearStale: () => {},
      forgetSession: id => { forgotten.push(id); mapped = undefined },
      ownerOf: path => (path === ownDir ? root : undefined),
    }

    let receivedHost
    const fakeWd = {
      get: () => ownDir,
      async ensure() { return ownDir },
      async set(agent, path, signal, host) {
        receivedHost = host
        return otherDir
      },
      workingDirectoryProjectionHandle: { stateOf: () => null },
    }
    const fakeCtx = {
      get: name => (name === 'workingDirectory' ? fakeWd : undefined),
    }

    const unpatch = patchWorkingDirectory(fakeCtx, iso)
    const host = { id: 'remote-host', cwd: '/remote/project' }
    const result = await fakeWd.set({ session: { id: sessionId } }, otherDir, undefined, host)
    assert.equal(result, otherDir)
    assert.deepEqual(receivedHost, host)
    assert.deepEqual(forgotten, [sessionId])
    assert.equal(iso.sessionPath(sessionId), undefined)
    unpatch()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
