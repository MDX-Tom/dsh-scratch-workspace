/**
 * HTTP routes backing the Settings → Plugins GUI page.
 * @module dsh-scratch-workspace/lib/web
 */

import { Readable } from 'node:stream'
import { stat } from 'node:fs/promises'
import { resolveSessionDir } from './patch.js'
import { serviceOf, workspaceDirectoryOf } from './host.js'

export const LIST_ROUTE = '/scratch-workspace/workspaces'
export const TOGGLE_ROUTE = '/scratch-workspace/toggle'
export const GC_ROUTE = '/scratch-workspace/gc'
export const EVENTS_ROUTE = '/scratch-workspace/events'

// Backwards-compatibility aliases for dsh-session-isolation
export const LEGACY_LIST_ROUTE = '/session-isolation/workspaces'
export const LEGACY_TOGGLE_ROUTE = '/session-isolation/toggle'

export const OPEN_IN_APP_OPEN_PATH = '/open-in-app/open'

const MAX_BODY_BYTES = 4096

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function snapshot(ctx, iso) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const workspaces = registry?.list?.() ?? []
  const isolated = new Set(iso.roots())
  const hookReady = typeof iso.hooksReady === 'function' ? iso.hooksReady() === true : true
  const archived = new Set(registry?.archivedSessionIds ?? [])
  const entries = workspaces.map((workspace) => {
    const path = workspaceDirectoryOf(registry, workspace)
    const markerIsolated = isolated.has(path)
    const effective = hookReady && markerIsolated
    const verified = effective && (typeof iso.isVerifiedPath === 'function' ? iso.isVerifiedPath(path) === true : false)
    return {
      workspaceId: String(workspace.id),
      title: String(workspace.title ?? workspace.id ?? path ?? ''),
      path,
      isolates: effective,
      effective,
      markerIsolated,
      verified,
      hookReady,
      sessionCount: (workspace.sessionIds ?? []).filter(id => !archived.has(id)).length,
    }
  }).sort((left, right) => left.title.localeCompare(right.title))

  return {
    workspaces: entries,
    isolatedCount: entries.filter(entry => entry.isolates).length,
  }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * Owner check shared by every route.
 *
 * DSH 0.3 passes the authenticated peer as a third argument and expects
 * owner-only routes to enforce it. Older hosts call handlers with (req, res)
 * only; there the request must at least come from the loopback interface.
 */
export function isOwnerRequest(req, peer) {
  if (peer !== undefined) return peer?.principal?.kind === 'owner'
  const address = req?.socket?.remoteAddress
  return address === undefined || LOOPBACK.has(address)
}

/**
 * Whether a state-changing request carries a JSON content type. Browsers
 * cannot send that cross-origin without a CORS preflight, which closes the
 * classic form-post CSRF route.
 */
export function isJsonRequest(req) {
  const type = req?.headers?.['content-type']
  return typeof type === 'string' && type.toLowerCase().startsWith('application/json')
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function registerWebRoutes(ctx, webServer, iso, api, events) {
  if (!webServer || typeof webServer.register !== 'function') return () => {}
  if (!api) throw new Error('registerWebRoutes needs the isolation API')
  const disposers = []
  const sseClients = new Set()

  const broadcastRenamed = (event) => {
    if (event?.type !== 'session-renamed' || typeof event?.to !== 'string') return
    const frame = `event: session-renamed\ndata: ${JSON.stringify(event)}\n\n`
    for (const response of sseClients) {
      try {
        response.write(frame)
      } catch {
        sseClients.delete(response)
      }
    }
  }
  const offEvents = typeof events?.subscribe === 'function' ? events.subscribe(broadcastRenamed) : () => {}

  const forbid = res => json(res, 403, { error: 'owner access required' })
  const fail = (res, error) => {
    const status = error instanceof HttpError ? error.status : 500
    json(res, status, { error: error instanceof Error ? error.message : String(error) })
  }

  const handleList = (req, res, peer) => {
    if (!isOwnerRequest(req, peer)) {
      forbid(res)
      return
    }
    try {
      json(res, 200, snapshot(ctx, iso))
    } catch (error) {
      fail(res, error)
    }
  }

  const handleToggle = async (req, res, peer) => {
    if (!isOwnerRequest(req, peer)) {
      forbid(res)
      return
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'use POST' })
      return
    }
    if (!isJsonRequest(req)) {
      json(res, 415, { error: 'content-type must be application/json' })
      return
    }
    try {
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error))
      }
      const { workspaceId, enabled } = body ?? {}
      if (typeof workspaceId !== 'string' || workspaceId === '' || typeof enabled !== 'boolean') {
        throw new HttpError(400, 'body must be { workspaceId: string, enabled: boolean }')
      }
      const known = (serviceOf(ctx, 'workspaceRegistry')?.list?.() ?? []).some(ws => String(ws?.id) === workspaceId)
      if (!known) throw new HttpError(404, `unknown workspace ${JSON.stringify(workspaceId)}`)
      const result = await api.setIsolated(workspaceId, enabled)
      const payload = snapshot(ctx, iso)
      json(res, 200, {
        ...payload,
        toggle: {
          workspaceId,
          path: result.path,
          markerWritten: result.markerWritten === true,
          effective: result.effective === true,
          verified: result.verified === true,
          hookReady: result.hookReady === true,
        },
      })
    } catch (error) {
      fail(res, error)
    }
  }

  const handleGc = async (req, res, peer) => {
    if (!isOwnerRequest(req, peer)) {
      forbid(res)
      return
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'use POST' })
      return
    }
    if (!isJsonRequest(req)) {
      json(res, 415, { error: 'content-type must be application/json' })
      return
    }
    try {
      const cleaned = await api.cleanOrphans()
      json(res, 200, { success: true, cleanedCount: cleaned.length, cleaned })
    } catch (error) {
      fail(res, error)
    }
  }

  const handleEvents = (req, res, peer) => {
    if (!isOwnerRequest(req, peer)) {
      forbid(res)
      return
    }
    if (req.method && req.method !== 'GET') {
      json(res, 405, { error: 'use GET' })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
    })
    res.write('retry: 5000\n\n: connected\n\n')
    sseClients.add(res)
    const cleanup = () => {
      sseClients.delete(res)
    }
    req.on?.('close', cleanup)
    res.on?.('close', cleanup)
  }

  // Register modern routes
  disposers.push(webServer.register({ kind: 'exact', path: LIST_ROUTE, handler: handleList }))
  disposers.push(webServer.register({ kind: 'exact', path: TOGGLE_ROUTE, handler: handleToggle }))
  disposers.push(webServer.register({ kind: 'exact', path: GC_ROUTE, handler: handleGc }))
  disposers.push(webServer.register({ kind: 'exact', path: EVENTS_ROUTE, handler: handleEvents }))

  // Register legacy aliases
  disposers.push(webServer.register({ kind: 'exact', path: LEGACY_LIST_ROUTE, handler: handleList }))
  disposers.push(webServer.register({ kind: 'exact', path: LEGACY_TOGGLE_ROUTE, handler: handleToggle }))

  // Intercept open-in-app to rewrite stale or renamed session directories
  disposers.push(interceptOpenInApp(webServer, iso, ctx))

  return () => {
    offEvents?.()
    for (const response of sseClients) {
      try {
        response.end()
      } catch {}
    }
    sseClients.clear()
    for (const d of disposers.splice(0).reverse()) d?.()
  }
}

function createFakeReq(originalReq, buffer) {
  const fakeStream = Readable.from([buffer])
  return new Proxy(originalReq, {
    get(target, prop, receiver) {
      if (
        prop === Symbol.asyncIterator ||
        prop === 'read' ||
        prop === 'on' ||
        prop === 'once' ||
        prop === 'pipe' ||
        prop === 'resume' ||
        prop === 'pause'
      ) {
        const val = fakeStream[prop]
        return typeof val === 'function' ? val.bind(fakeStream) : val
      }
      if (prop === 'headers') {
        return {
          ...target.headers,
          'content-length': String(buffer.length),
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
}

export function interceptOpenInApp(webServer, iso, ctx) {
  if (!webServer || typeof webServer.register !== 'function') return () => {}

  const wrapHandler = (originalHandler) => {
    if (typeof originalHandler !== 'function') return originalHandler
    if (originalHandler.__dsh_scratch_wrapped) return originalHandler

    // Every argument after (req, res) — DSH 0.3 passes the authenticated peer —
    // reaches the original handler unchanged; dropping it makes the host refuse
    // every request as "owner access required".
    const wrapped = async function openInAppHandler(req, res, ...rest) {
      // Non-POST requests, and requests the host is about to refuse, reach the
      // original handler untouched: no body is read and no path is resolved
      // on behalf of an unauthenticated caller.
      if (req.method !== 'POST' || !isOwnerRequest(req, rest[0])) {
        return originalHandler(req, res, ...rest)
      }

      const chunks = []
      let size = 0
      let tooLarge = false
      try {
        for await (const chunk of req) {
          size += chunk.length
          if (size > 65536) {
            tooLarge = true
            break
          }
          chunks.push(chunk)
        }
      } catch {}

      if (tooLarge) {
        json(res, 413, { error: 'request body is too large' })
        return undefined
      }
      const rawBuffer = Buffer.concat(chunks)

      let body = null
      try {
        body = JSON.parse(rawBuffer.toString('utf8'))
      } catch {}

      if (!body || typeof body.path !== 'string') {
        const fakeReq = createFakeReq(req, rawBuffer)
        return originalHandler(fakeReq, res, ...rest)
      }

      let isDir = false
      try {
        isDir = (await stat(body.path)).isDirectory()
      } catch {
        isDir = false
      }

      if (!isDir) {
        const targetPath = await resolveSessionDir(body.path, { iso, ctx })
        if (targetPath && targetPath !== body.path) {
          body.path = targetPath
          const newBuffer = Buffer.from(JSON.stringify(body), 'utf8')
          const fakeReq = createFakeReq(req, newBuffer)
          return originalHandler(fakeReq, res, ...rest)
        }
      }

      const fakeReq = createFakeReq(req, rawBuffer)
      return originalHandler(fakeReq, res, ...rest)
    }

    wrapped.__dsh_scratch_wrapped = true
    wrapped.__dsh_scratch_original = originalHandler
    return wrapped
  }

  // 1. If /open-in-app/open is already registered in webServer.exact
  const existingRoute = webServer.exact?.get(OPEN_IN_APP_OPEN_PATH)
  let originalExactHandler = undefined
  if (existingRoute && typeof existingRoute.handler === 'function') {
    originalExactHandler = existingRoute.handler
    existingRoute.handler = wrapHandler(existingRoute.handler)
  }

  // 2. Wrap webServer.register to catch future /open-in-app/open registrations
  const originalRegister = webServer.register
  const wrappedRegister = function register(route) {
    if (route?.kind === 'exact' && route?.path === OPEN_IN_APP_OPEN_PATH && typeof route.handler === 'function') {
      route.handler = wrapHandler(route.handler)
    }
    return originalRegister.call(this ?? webServer, route)
  }
  webServer.register = wrappedRegister

  return () => {
    // Only undo our own wrapper: a later wrapper installed by someone else stays.
    if (webServer.register === wrappedRegister) webServer.register = originalRegister
    if (existingRoute && originalExactHandler && existingRoute.handler?.__dsh_scratch_wrapped) {
      existingRoute.handler = originalExactHandler
    }
    const current = webServer.exact?.get?.(OPEN_IN_APP_OPEN_PATH)
    if (current && current.handler?.__dsh_scratch_wrapped) {
      current.handler = current.handler.__dsh_scratch_original
    }
  }
}
