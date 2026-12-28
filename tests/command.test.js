import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { registerCommands } from '../lib/command.js'

test('registerCommands registers /scratch and /isolate and executes commands', async () => {
  const registered = new Map()
  const mockCommands = {
    register: (def) => {
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    },
  }

  const mockCtx = {
    get: (key) => (key === 'commands' ? mockCommands : undefined),
  }

  let cleaned = false
  let isolatedSet = false
  let isolatedOnDisk = true

  const mockIso = {
    roots: () => ['/workspace/mock'],
    ownerOf: (path) => (path.startsWith('/workspace/mock') ? '/workspace/mock' : undefined),
    isIsolated: (path) => path === '/workspace/mock',
    workspaceRoot: (path) => (path === '/workspace/mock' ? path : undefined),
    sessionPath: (id) => `/workspace/mock/${id}`,
  }

  const mockApi = {
    cleanOrphans: async () => {
      cleaned = true
      return { scannedCount: 3, cleanedCount: 2 }
    },
    isIsolatedPath: async (path) => path === '/workspace/mock' && isolatedOnDisk,
    setIsolatedPath: async (_path, enabled) => {
      isolatedSet = enabled
      isolatedOnDisk = enabled
      return { isolates: enabled }
    },
  }

  const unregister = registerCommands(mockCtx, mockIso, mockApi)

  assert.equal(registered.has('scratch'), true)
  assert.equal(registered.has('isolate'), true)

  const scratch = registered.get('scratch')

  // Test status
  const statusRes = await scratch.handler({
    rawInput: 'status',
    agent: {
      session: {
        id: 'session-abc',
        header: { cwd: '/workspace/mock/session-abc' },
      },
    },
  })
  assert.equal(statusRes.kind, 'success')
  assert.match(statusRes.text, /工作区隔离状态/)
  assert.match(statusRes.text, /已启用/)

  // Test gc
  const gcRes = await scratch.handler({
    rawInput: 'gc',
    agent: {
      session: {
        id: 'session-abc',
        header: { cwd: '/workspace/mock/session-abc' },
      },
    },
  })
  assert.equal(gcRes.kind, 'success')
  assert.equal(cleaned, true)
  assert.match(gcRes.text, /磁盘清理完成/)
  assert.match(gcRes.text, /含文件的目录不会被删除/)

  // Test enable
  const enableRes = await scratch.handler({
    rawInput: 'enable',
    agent: {
      session: {
        id: 'session-abc',
        header: { cwd: '/workspace/mock/session-abc' },
      },
    },
  })
  assert.equal(enableRes.kind, 'success')
  assert.equal(isolatedSet, true)

  // Test disable
  const disableRes = await scratch.handler({
    rawInput: 'disable',
    agent: {
      session: {
        id: 'session-abc',
        header: { cwd: '/workspace/mock/session-abc' },
      },
    },
  })
  assert.equal(disableRes.kind, 'success')
  assert.equal(isolatedSet, false)

  // Test unregister disposer
  unregister()
  assert.equal(registered.size, 0)
  assert.doesNotMatch(statusRes.text, /\*\*/, 'command output should be plain text without raw Markdown **')
})

test('client.js decorates /scratch & /isolate with popupSelect and shows Hero feedback in blank conversations', async () => {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded = null
  const fetchCalls = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) { loaded = entry },
      },
    },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts })
      if (url === '/scratch-workspace/workspaces') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            isolatedCount: 1,
            workspaces: [
              { workspaceId: 'ws-1', title: 'demo', path: '/workspace/demo', isolates: true, sessionCount: 2 },
              { workspaceId: 'ws-2', title: 'other', path: '/workspace/other', isolates: false, sessionCount: 0 },
            ],
          }),
        }
      }
      if (url === '/scratch-workspace/gc') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ success: true, cleanedCount: 3, cleaned: [] }),
        }
      }
      return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) }
    },
    console,
    Object,
    JSON,
    Set,
    Map,
    Array,
    String,
    Boolean,
    Promise,
    Error,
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

  const decorations = new Map()
  const slots = new Map()
  const listeners = new Map()
  let cleanup = null

  const ctx = {
    slots: {
      inject(_name, fn) { return fn() },
      register(meta, component) {
        const key = meta.id ?? meta.key
        slots.set(key, { meta, component })
        return () => { slots.delete(key) }
      },
    },
    get(name) {
      if (name === 'commandUi') {
        return {
          decorate(def) {
            decorations.set(def.name, def)
            return () => decorations.delete(def.name)
          },
        }
      }
      if (name === 'sessions') {
        return {
          binding(id) {
            return { session: { getSnapshot: () => ({ blank: id === 'blank-sess' }) } }
          },
          list: {
            getSnapshot: () => ({
              byId: {
                'blank-sess': { blank: true, cwd: '/workspace/demo' },
                'active-sess': { blank: false, cwd: '/workspace/demo' },
              },
            }),
          },
        }
      }
      return undefined
    },
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    effect(fn) { cleanup = fn() },
  }

  exports.apply(ctx)

  assert.ok(decorations.has('scratch'))
  assert.ok(decorations.has('isolate'))
  assert.equal(decorations.get('scratch').ui.kind, 'popupSelect')
  assert.equal(slots.get('dsh-scratch-workspace#scratch-workspace')?.meta.name, 'plugins.row.config')
  const rowConfig = slots.get('dsh-scratch-workspace#scratch-workspace')
  assert.equal(rowConfig.component({ view: 'summary' }), null)
  assert.ok(rowConfig.component({ view: 'page' }))
  assert.ok(slots.has('scratch-workspace-feedback'))

  const options = await decorations.get('scratch').ui.options({ sessionId: 'blank-sess' })
  assert.ok(options.some(o => o.id === 'action:status'))
  assert.ok(options.some(o => o.id === 'toggle:ws-1:0'))
  assert.ok(options.some(o => o.id === 'action:gc'))

  // Select GC from popup inside blank session
  await decorations.get('scratch').ui.onSelect({ id: 'action:gc' }, { sessionId: 'blank-sess' })
  assert.ok(fetchCalls.some(c => c.url === '/scratch-workspace/gc'))

  const Overlay = slots.get('scratch-workspace-feedback').component
  assert.ok(Overlay({ sessionId: 'blank-sess' }) !== null)
  assert.equal(Overlay({ sessionId: 'active-sess' }), null)

  // Command execution in active session should not duplicate CommandStatusRow
  listeners.get('command/executed')('active-sess', 'scratch', { kind: 'success', text: 'active' })
  assert.equal(Overlay({ sessionId: 'active-sess' }), null)

  // Command execution in blank session renders Hero overlay
  listeners.get('command/executed')('blank-sess', 'scratch', { kind: 'success', text: 'blank status' })
  assert.ok(Overlay({ sessionId: 'blank-sess' }) !== null)

  cleanup?.()
  assert.equal(decorations.size, 0)
  assert.equal(slots.size, 0)
})
