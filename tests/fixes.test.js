import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { cleanOrphans, mergeDirectoryInto, removeSessionDir } from '../lib/gc.js'
import { createIsolationState } from '../lib/state.js'
import {
  cleanEmptySessionDir,
  isolatedSessionsApi,
  patchRegistry,
  patchSessionCreate,
} from '../lib/patch.js'
import {
  isIsolated,
  MARKER_NAME,
  OPT_OUT_MARKER_NAME,
  SESSION_DIR_PATTERN,
  sanitizeTitleForPath,
  setIsolated,
} from '../lib/isolate.js'
import { registerIsolationTool, resolveToolPath } from '../lib/tool.js'
import { interceptOpenInApp, OPEN_IN_APP_OPEN_PATH, registerWebRoutes, TOGGLE_ROUTE, GC_ROUTE } from '../lib/web.js'
import apply from '../index.js'

async function stage() {
  return await mkdtemp(join(tmpdir(), 'dsh-fixes-'))
}

const exists = path => stat(path).then(() => true, () => false)

function fakeRegistry(root, extra = {}) {
  const ws = { id: 'default-workspace', title: 'default-workspace', path: root, sessionIds: [] }
  return {
    ws,
    registry: {
      host: { candidateMatches: () => false, rememberSessionPath() {} },
      list: () => [ws],
      get: id => (id === ws.id ? ws : undefined),
      archivedSessionIds: [],
      ...extra,
    },
  }
}

function fakeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(payload = '') { this.body += payload },
  }
}

function jsonReq(body, { method = 'POST', type = 'application/json' } = {}) {
  const buffer = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  return Object.assign(Readable.from([buffer]), { method, headers: type ? { 'content-type': type } : {} })
}

/* ---------------------------------------------------------------- *
 * P0: no data loss, no root deletion
 * ---------------------------------------------------------------- */

test('GC merges a pre-rename duplicate without losing files on name clashes', async () => {
  const root = await stage()
  try {
    const raw = join(root, 'session-abcd1234')
    const titled = join(root, 'session-foo-abcd1234')
    await mkdir(join(raw, 'src'), { recursive: true })
    await writeFile(join(raw, 'src/new.js'), 'NEW WORK')
    await writeFile(join(raw, 'notes.md'), 'raw notes')
    await mkdir(join(titled, 'src'), { recursive: true })
    await writeFile(join(titled, 'src/old.js'), 'old')
    await writeFile(join(titled, 'notes.md'), 'titled notes')

    const cleaned = await cleanOrphans({ roots: [root], knownSessionIds: new Set(['session-abcd1234-0000']) })

    assert.deepEqual(cleaned.map(entry => entry.reason), ['pre-rename-duplicate'])
    assert.deepEqual((await readdir(join(titled, 'src'))).sort(), ['new.js', 'old.js'])
    assert.equal(await readFile(join(titled, 'src/new.js'), 'utf8'), 'NEW WORK')
    // The clashing file is kept next to the original, never overwritten.
    assert.equal(await readFile(join(titled, 'notes.md'), 'utf8'), 'titled notes')
    const alias = (await readdir(titled)).find(name => name.startsWith('notes.conflict-'))
    assert.ok(alias, 'conflicting file is kept under a .conflict- name')
    assert.equal(await readFile(join(titled, alias), 'utf8'), 'raw notes')
    assert.equal(await exists(raw), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GC leaves a pre-rename lookalike alone when no known session has that id', async () => {
  const root = await stage()
  try {
    // A user's own folders that merely look like session directories (dates are hex).
    await mkdir(join(root, 'session-20261216'))
    await writeFile(join(root, 'session-20261216', 'diary.txt'), 'mine')
    await mkdir(join(root, 'session-notes-20261216'))

    const cleaned = await cleanOrphans({ roots: [root], knownSessionIds: new Set() })

    assert.equal(cleaned.length, 0)
    assert.equal(await readFile(join(root, 'session-20261216', 'diary.txt'), 'utf8'), 'mine')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mergeDirectoryInto keeps the source when an entry cannot be moved', async () => {
  const root = await stage()
  try {
    const source = join(root, 'a')
    const target = join(root, 'b')
    await mkdir(join(source, 'deep/er'), { recursive: true })
    await writeFile(join(source, 'deep/er/file.txt'), 'x')
    await mkdir(join(target, 'deep/er'), { recursive: true })
    await writeFile(join(target, 'deep/er/file.txt'), 'y')

    const result = await mergeDirectoryInto(source, target)
    assert.equal(result.conflicts, 1)
    assert.equal(result.failed, 0)
    assert.equal(await readFile(join(target, 'deep/er/file.txt'), 'utf8'), 'y')
    const names = await readdir(join(target, 'deep/er'))
    assert.equal(names.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removeSessionDir refuses a directory that still holds files', async () => {
  const root = await stage()
  try {
    const dir = join(root, 'session-aaaabbbb')
    await mkdir(dir)
    await writeFile(join(dir, 'keep.txt'), 'keep')
    assert.equal(await removeSessionDir(dir), false)
    assert.equal(await readFile(join(dir, 'keep.txt'), 'utf8'), 'keep')
    await rm(join(dir, 'keep.txt'))
    await writeFile(join(dir, '.DS_Store'), '')
    assert.equal(await removeSessionDir(dir), true)
    assert.equal(await exists(dir), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('archiving a session whose cwd is the Workspace root never removes the root', async () => {
  const root = await stage()
  try {
    const { registry } = fakeRegistry(root)
    const iso = createIsolationState({ workspaceRegistry: registry })
    await iso.scanNow()
    assert.deepEqual(iso.roots(), [root])
    patchRegistry(registry, iso)

    registry.host.rememberSessionPath('session-legacy0001', root)
    assert.equal(iso.ownerSessionOf(root), undefined, 'a root is never bound to one session')
    assert.equal(iso.recordSessionPath('session-legacy0001', root), false)

    await cleanEmptySessionDir('session-legacy0001', iso, registry)
    assert.equal(await exists(root), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------- *
 * Default workspace opt-out and model tool guard rails
 * ---------------------------------------------------------------- */

test('the default workspace can be opted out of automatic isolation', async () => {
  const root = await stage()
  try {
    assert.equal(await isIsolated(root, root), true)
    assert.equal(await setIsolated(root, false, { isDefault: true }), false)
    assert.equal(await exists(join(root, OPT_OUT_MARKER_NAME)), true)
    assert.equal(await isIsolated(root, root), false)
    assert.equal(await setIsolated(root, true, { isDefault: true }), true)
    assert.equal(await exists(join(root, OPT_OUT_MARKER_NAME)), false)
    assert.equal(await exists(join(root, MARKER_NAME)), true)
    assert.equal(await isIsolated(root, root), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('setIsolated never creates a missing directory', async () => {
  const root = await stage()
  try {
    const missing = join(root, 'nope', 'deeper')
    await assert.rejects(() => setIsolated(missing, true), /does not exist/)
    assert.equal(await exists(join(root, 'nope')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('api.setIsolatedPath disables the default workspace for real', async () => {
  const root = await stage()
  try {
    const { registry } = fakeRegistry(root)
    const ctx = { workspaceRegistry: registry, logger: { info() {}, warn() {} } }
    const iso = createIsolationState(ctx)
    iso.setCreateHookReady(true)
    iso.setWorkingDirectoryHookReady(true)
    await iso.scanNow()
    const api = isolatedSessionsApi(ctx, iso)
    assert.equal(await api.isIsolatedPath(root), true)
    const result = await api.setIsolatedPath(root, false)
    assert.equal(result.isolates, false)
    assert.equal(await api.isIsolatedPath(root), false)
    assert.deepEqual(iso.roots(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveToolPath resolves relative paths against the session, not the host process', () => {
  assert.equal(resolveToolPath('sub', '/work/proj'), '/work/proj/sub')
  assert.equal(resolveToolPath('/abs/dir', '/work/proj'), '/abs/dir')
  assert.equal(resolveToolPath('', '/work/proj'), '/work/proj')
  assert.equal(resolveToolPath('relative', undefined), undefined)
})

test('session_isolation only enables registered workspaces and reports default isolation', async () => {
  const root = await stage()
  const elsewhere = await stage()
  try {
    const { registry } = fakeRegistry(root)
    let tool
    const ctx = {
      workspaceRegistry: registry,
      tools: { register(def) { tool = def; return () => {} } },
      logger: { info() {}, warn() {} },
    }
    const iso = createIsolationState(ctx)
    iso.setCreateHookReady(true)
    iso.setWorkingDirectoryHookReady(true)
    await iso.scanNow()
    const api = isolatedSessionsApi(ctx, iso)
    registerIsolationTool(ctx, iso, api)
    const exec = { agent: { session: { header: { cwd: join(root, 'session-12345678') } } } }

    const status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.path, root)
    assert.equal(status.isolates, true, 'default workspace is reported as isolated')

    await assert.rejects(() => tool.execute({ action: 'enable', path: elsewhere }, exec), /registered workspace/)
    assert.equal(await exists(join(elsewhere, MARKER_NAME)), false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
  }
})

/* ---------------------------------------------------------------- *
 * Lifecycle, web routes, list projection, naming
 * ---------------------------------------------------------------- */

test('a failing apply leaves no host service patched', async () => {
  const root = await stage()
  try {
    const { registry } = fakeRegistry(root)
    const create = async () => ({ sessionId: 'x' })
    const controller = { create }
    const effects = []
    const ctx = {
      workspaceRegistry: registry,
      sessionController: controller,
      tools: { register() { throw new Error('tools unavailable') } },
      provide: () => () => {},
      on: () => () => {},
      effect(fn) { effects.push(fn()) },
      logger: { info() {}, warn() {} },
    }
    await assert.rejects(() => apply(ctx, {}), /tools unavailable/)
    assert.equal(controller.create, create, 'sessionController.create restored')
    for (const dispose of effects) dispose?.()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('web routes reject non-JSON posts, unknown workspaces and non-owner peers', async () => {
  const root = await stage()
  try {
    const { registry } = fakeRegistry(root)
    const ctx = { workspaceRegistry: registry }
    const iso = createIsolationState(ctx)
    await iso.scanNow()
    const api = isolatedSessionsApi(ctx, iso)
    const routes = new Map()
    const ws = {
      exact: routes,
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    }
    const off = registerWebRoutes(ctx, ws, iso, api)
    const owner = { principal: { kind: 'owner' } }

    let res = fakeRes()
    await routes.get(TOGGLE_ROUTE).handler(jsonReq('workspaceId=x', { type: 'text/plain' }), res, owner)
    assert.equal(res.status, 415)

    res = fakeRes()
    await routes.get(TOGGLE_ROUTE).handler(jsonReq({ workspaceId: 'nope', enabled: true }), res, owner)
    assert.equal(res.status, 404)

    res = fakeRes()
    await routes.get(TOGGLE_ROUTE).handler(jsonReq('{bad json'), res, owner)
    assert.equal(res.status, 400)

    res = fakeRes()
    await routes.get(GC_ROUTE).handler(jsonReq({}), res, { principal: { kind: 'guest' } })
    assert.equal(res.status, 403)

    res = fakeRes()
    const remote = Object.assign(jsonReq({}), { socket: { remoteAddress: '10.0.0.8' } })
    await routes.get(GC_ROUTE).handler(remote, res, undefined)
    assert.equal(res.status, 403, 'hosts without a peer only accept loopback callers')

    off()
    assert.equal(routes.size, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('open-in-app interceptor never reads the body of a non-owner request', async () => {
  let consumed = false
  let receivedPeer
  const original = async (req, res, peer) => {
    receivedPeer = peer
    res.end()
  }
  const routes = new Map([[OPEN_IN_APP_OPEN_PATH, { kind: 'exact', path: OPEN_IN_APP_OPEN_PATH, handler: original }]])
  const ws = { exact: routes, register(route) { routes.set(route.path, route); return () => {} } }
  const off = interceptOpenInApp(ws, { roots: () => [] }, {})
  const req = Object.assign(Readable.from([Buffer.from('{"path":"/x"}')]), { method: 'POST', headers: {} })
  req.on('data', () => { consumed = true })
  req.pause()
  const guest = { principal: { kind: 'guest' } }
  await routes.get(OPEN_IN_APP_OPEN_PATH).handler(req, fakeRes(), guest)
  assert.equal(receivedPeer, guest)
  assert.equal(consumed, false)
  off()
  assert.equal(routes.get(OPEN_IN_APP_OPEN_PATH).handler, original)
})

test('list projection copies items instead of mutating host objects', async () => {
  const root = await stage()
  try {
    const titled = join(root, 'session-title-f2c3b89c')
    await mkdir(titled)
    const item = Object.freeze({ sessionId: 'session-f2c3b89c-de5f-4067-8f8a-f6f4d8a442f4', cwd: join(root, 'session-gone0000') })
    const controller = {
      async create() {},
      async list() { return Object.freeze({ items: Object.freeze([item]) }) },
    }
    const iso = {
      sessionPath: () => undefined,
      roots: () => [root],
      ownerOf: () => root,
      rewritePath: p => p,
      recordSessionPath: () => {},
      recordRename: () => {},
    }
    patchSessionCreate({ sessionController: controller, workspaceRegistry: { get: () => undefined } }, iso)
    const res = await controller.list()
    assert.equal(res.items[0].cwd, titled)
    assert.equal(item.cwd, join(root, 'session-gone0000'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('session directory names are matched strictly and titles are sanitised by code point', () => {
  assert.equal(SESSION_DIR_PATTERN.test('session-ABCDEF12'), false)
  assert.equal(SESSION_DIR_PATTERN.test('session-abcdef12'), true)
  assert.equal(SESSION_DIR_PATTERN.test('session-标题-abcdef12-2'), true)
  const emoji = '😀'.repeat(40)
  const clean = sanitizeTitleForPath(emoji)
  assert.equal(Array.from(clean).length, 30)
  assert.equal(clean.isWellFormed?.() ?? true, true)
  assert.equal(sanitizeTitleForPath('..'), '')
  assert.equal(sanitizeTitleForPath('report.'), 'report')
})
