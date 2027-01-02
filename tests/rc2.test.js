import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import { createEventHub } from '../lib/events.js'
import { createIsolationState } from '../lib/state.js'
import { MARKER_NAME } from '../lib/isolate.js'
import { renameSessionDirToTitle } from '../lib/patch.js'
import { EVENTS_ROUTE, registerWebRoutes } from '../lib/web.js'

async function stage() {
  return await mkdtemp(join(tmpdir(), 'dsh-rc2-'))
}

function createTimers() {
  const entries = new Map()
  let nextId = 1
  return {
    setTimeout(fn, delay) {
      const id = nextId++
      entries.set(id, { fn, delay })
      return id
    },
    clearTimeout(id) {
      entries.delete(id)
    },
    flushNext() {
      const first = entries.entries().next()
      if (first.done) return false
      const [id, entry] = first.value
      entries.delete(id)
      entry.fn()
      return true
    },
    pending() {
      return entries.size
    },
  }
}

test('DSH 0.4 rc.2: rename completion broadcasts session-renamed and SSE emits the new path', async () => {
  const root = await stage()
  try {
    await writeFile(join(root, MARKER_NAME), '# isolate\n')
    const sessionId = 'session-0123abcd-1111-2222-3333-444444444444'
    const oldDir = join(root, 'session-0123abcd')
    await mkdir(oldDir)

    const workspace = { id: 'ws-demo', title: 'demo', path: root, sessionIds: [] }
    const registry = {
      list: () => [workspace],
      get: id => (id === workspace.id ? workspace : undefined),
      environments: { get: () => undefined },
    }
    const ctx = {
      workspaceRegistry: registry,
      logger: { warn() {}, info() {} },
    }
    const iso = createIsolationState(ctx)
    await iso.scanNow()
    iso.recordSessionPath(sessionId, oldDir)

    const events = createEventHub()
    const routes = new Map()
    const webServer = {
      exact: routes,
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    }
    const offRoutes = registerWebRoutes(ctx, webServer, iso, {}, events)
    assert.ok(routes.has(EVENTS_ROUTE))

    const owner = { principal: { kind: 'owner' } }
    const response = {
      status: 200,
      headers: {},
      chunks: [],
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
      },
      write(chunk) {
        this.chunks.push(String(chunk))
      },
      end() {},
      on() {},
    }
    routes.get(EVENTS_ROUTE).handler({ method: 'GET', on() {} }, response, owner)
    assert.match(response.headers['content-type'], /^text\/event-stream/)
    assert.match(response.chunks.join(''), /retry: 5000/)

    const guestResponse = {
      status: 0,
      writeHead(status) { this.status = status },
      end(body = '') { this.body = body },
    }
    routes.get(EVENTS_ROUTE).handler(
      { method: 'GET', on() {} },
      guestResponse,
      { principal: { kind: 'guest' } },
    )
    assert.equal(guestResponse.status, 403)

    const session = {
      id: sessionId,
      header: { cwd: oldDir },
      append() {},
      snapshotEvents() { return [] },
    }
    const renamed = await renameSessionDirToTitle(sessionId, '新标题', iso, registry, ctx, session)
    assert.equal(renamed.sessionId, sessionId)
    assert.equal(renamed.from, oldDir)
    assert.equal(renamed.to, join(root, 'session-新标题-0123abcd'))
    assert.equal(await stat(renamed.to).then(info => info.isDirectory()), true)

    events.emit({ type: 'session-renamed', ...renamed })
    const stream = response.chunks.join('')
    assert.match(stream, /event: session-renamed\n/)
    const data = stream.match(/event: session-renamed\ndata: (.+)\n\n/)?.[1]
    assert.ok(data)
    assert.deepEqual(JSON.parse(data), {
      type: 'session-renamed',
      sessionId,
      from: oldDir,
      to: renamed.to,
    })

    // A second call is a no-op (already renamed) and must not emit a duplicate.
    const noop = await renameSessionDirToTitle(sessionId, '新标题', iso, registry, ctx, session)
    assert.equal(noop, undefined)
    assert.equal((stream.match(/event: session-renamed/g) ?? []).length, 1)

    offRoutes()
    assert.equal(routes.has(EVENTS_ROUTE), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DSH 0.4 rc.2 desktop: startup reconciliation and repeated manual renames refresh without EventSource', async () => {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sources = []
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closed = false
      sources.push(this)
    }
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, [])
      this.listeners.get(name).push(fn)
    }
    removeEventListener(name, fn) {
      const list = this.listeners.get(name) ?? []
      this.listeners.set(name, list.filter(item => item !== fn))
    }
    emit(name, event) {
      for (const fn of this.listeners.get(name) ?? []) fn(event)
    }
    close() {
      this.closed = true
    }
  }
  const timers = createTimers()
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    location: { protocol: 'file:' },
    EventSource: FakeEventSource,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    console, Object, JSON, Set, Map, Array, String, Boolean, Promise, Error,
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded)
  const exports = loaded.factory((id) => {
    if (id === 'react') {
      return {
        useEffect() {},
        useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
        createElement: (...args) => ({ args }),
      }
    }
    throw new Error(`unexpected require(${id})`)
  })

  const refreshCalls = []
  const listeners = new Set()
  const state = {
    byId: {
      s1: { id: 's1', title: 'Greeting', cwd: '/workspace/session-0123abcd' },
    },
  }
  const normalize = () => {
    const out = {}
    for (const [id, row] of Object.entries(state.byId)) {
      out[id] = row.title
        ? { ...row, cwd: `/workspace/session-${row.title}-0123abcd` }
        : row
    }
    state.byId = out
  }
  const sessions = {
    refresh() {
      refreshCalls.push('refresh')
      normalize()
      for (const listener of [...listeners]) listener()
      return Promise.resolve()
    },
    binding() { return { session: { getSnapshot: () => ({ blank: false }) } } },
    list: {
      getSnapshot: () => ({ byId: state.byId }),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  }
  let cleanup = null
  const ctx = {
    slots: {
      inject(_name, fn) { return fn() },
      register() { return () => {} },
    },
    get(name) {
      if (name === 'sessions') return sessions
      return undefined
    },
    on() { return () => {} },
    effect(fn) { cleanup = fn() },
  }

  exports.apply(ctx)
  assert.equal(sources.length, 0, 'desktop file:// shell must not open an HTTP EventSource')
  assert.equal(timers.flushNext(), true, 'initial reconciliation is scheduled once')
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(refreshCalls.length, 1)
  assert.equal(state.byId.s1.cwd, '/workspace/session-Greeting-0123abcd')

  // Manual rename after the first titled name: cwd is the old titled folder,
  // not an untitled session-<short> folder, and must still trigger refresh.
  state.byId = { s1: { id: 's1', title: '123344444', cwd: '/workspace/session-Greeting-0123abcd' } }
  for (const listener of [...listeners]) listener()
  assert.equal(timers.flushNext(), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(refreshCalls.length, 2)
  assert.equal(state.byId.s1.cwd, '/workspace/session-123344444-0123abcd')
  assert.equal(listeners.size, 1)

  // A second manual rename must be picked up the same way.
  state.byId = { s1: { id: 's1', title: '最终名称', cwd: '/workspace/session-123344444-0123abcd' } }
  for (const listener of [...listeners]) listener()
  assert.equal(timers.flushNext(), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(refreshCalls.length, 3)
  assert.equal(state.byId.s1.cwd, '/workspace/session-最终名称-0123abcd')

  cleanup?.()
  assert.equal(listeners.size, 0)
  assert.equal(timers.pending(), 0)
})

test('DSH 0.4 rc.2 web: SSE session-renamed invalidates a stale titled row and refreshes the list', async () => {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sources = []
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closed = false
      sources.push(this)
    }
    addEventListener(name, fn) {
      if (!this.listeners.has(name)) this.listeners.set(name, [])
      this.listeners.get(name).push(fn)
    }
    removeEventListener() {}
    emit(name, event) {
      for (const fn of this.listeners.get(name) ?? []) fn(event)
    }
    close() {
      this.closed = true
    }
  }
  const timers = createTimers()
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    location: { protocol: 'https:' },
    EventSource: FakeEventSource,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    console, Object, JSON, Set, Map, Array, String, Boolean, Promise, Error,
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded)
  const exports = loaded.factory((id) => {
    if (id === 'react') {
      return {
        useEffect() {},
        useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
        createElement: (...args) => ({ args }),
      }
    }
    throw new Error(`unexpected require(${id})`)
  })

  const refreshCalls = []
  const state = { byId: {} }
  const sessions = {
    refresh() {
      refreshCalls.push('refresh')
      if (state.byId.s1?.title) {
        state.byId = {
          s1: {
            ...state.byId.s1,
            cwd: `/workspace/session-${state.byId.s1.title}-0123abcd`,
          },
        }
      }
      return Promise.resolve()
    },
    binding() { return { session: { getSnapshot: () => ({ blank: false }) } } },
    list: {
      getSnapshot: () => ({ byId: state.byId }),
      subscribe() { return () => {} },
    },
  }
  let cleanup = null
  const ctx = {
    slots: { inject(_name, fn) { return fn() }, register() { return () => {} } },
    get(name) { return name === 'sessions' ? sessions : undefined },
    on() { return () => {} },
    effect(fn) { cleanup = fn() },
  }

  exports.apply(ctx)
  assert.equal(sources.length, 1)
  assert.equal(sources[0].url, EVENTS_ROUTE)
  assert.equal(timers.flushNext(), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(refreshCalls.length, 1)
  state.byId = { s1: { id: 's1', title: 'Greeting', cwd: '/workspace/session-0123abcd' } }
  sources[0].emit('session-renamed', {
    type: 'session-renamed',
    sessionId: 'session-0123abcd-1111-2222-3333-444444444444',
    from: '/tmp/old',
    to: '/tmp/new',
  })
  assert.equal(timers.flushNext(), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(refreshCalls.length, 2)
  assert.equal(state.byId.s1.cwd, '/workspace/session-Greeting-0123abcd')

  cleanup?.()
  assert.equal(sources[0].closed, true)
})
