/**
 * Model-facing control of session isolation and scratch directory GC.
 * Actions: status, list, enable, disable, gc.
 *
 * Guard rails for a model-controlled tool:
 * - `enable` / `disable` only accept a registered Workspace directory; nothing
 *   is ever created on disk except the marker files themselves.
 * - Relative paths resolve against the calling session's working directory,
 *   never against the host process directory.
 * @module dsh-scratch-workspace/lib/tool
 */

import { isAbsolute, resolve } from 'node:path'

function sessionWorkspace(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

/**
 * Resolve the tool's `path` argument.
 * @param raw - argument as given by the model.
 * @param base - the calling session's directory, used for relative paths.
 * @returns an absolute path, or undefined when none can be determined.
 */
export function resolveToolPath(raw, base) {
  const value = String(raw ?? '').trim()
  if (value === '') return base === undefined ? undefined : resolve(base)
  if (isAbsolute(value)) return resolve(value)
  if (base === undefined) return undefined
  return resolve(base, value)
}

/**
 * Register the `session_isolation` tool.
 * @param ctx - Cordis context.
 * @param iso - shared isolation state.
 * @param api - public isolation API (passed directly; never looked up as a ctx property).
 * @returns disposer.
 */
export function registerIsolationTool(ctx, iso, api) {
  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return () => {}
  if (!api) throw new Error('registerIsolationTool needs the isolation API')

  return tools.register({
    name: 'session_isolation',
    description: [
      'Read or change whether a registered workspace directory gives every new session its own working folder, or trigger disk GC.',
      '',
      'While isolation is on for a directory, each NEW session created there works in its own',
      '"session-<id>" subfolder. Under DSH\'s default workspace-write permission preset that',
      'subfolder is also the session\'s write boundary (files elsewhere stay readable but not',
      'writable); under full access it only changes the working directory.',
      '',
      'Actions:',
      '- status: check one directory',
      '- list: list all isolated directories',
      '- enable: turn on isolation for a registered workspace directory',
      '- disable: turn off isolation for a registered workspace directory',
      '- gc: remove empty abandoned session folders (folders with files are never deleted)',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'list', 'enable', 'disable', 'gc'],
          description: 'status, list, enable, disable, gc.',
        },
        path: {
          type: 'string',
          description: 'Workspace directory for status/enable/disable; relative paths resolve against the session working directory; defaults to the session workspace.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        required: ['action'],
        properties: {
          action: { type: 'string' },
          path: { type: 'string' },
          isolates: { type: 'boolean' },
          markerWritten: { type: 'boolean' },
          effective: { type: 'boolean' },
          verified: { type: 'boolean' },
          hookReady: { type: 'boolean' },
          isolatedPaths: { type: 'array', items: { type: 'string' } },
          cleanedCount: { type: 'number' },
        },
      },
      render: (_args, value) => {
        const lines = []
        if (value.action === 'gc') {
          lines.push(`Disk GC completed. Removed ${value.cleanedCount ?? 0} empty abandoned directories.`)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (value.path !== undefined) {
          const state = value.isolates === true
            ? (value.verified === true
                ? 'ON (verified by a new isolated session)'
                : 'ON (effective; awaiting a new-session verification)')
            : value.markerWritten === true
              ? 'MARKER WRITTEN (not effective in this process yet)'
              : 'OFF'
          lines.push(`${value.path} — per-session working directories are ${state}.`)
          if (value.isolates === true) lines.push('New sessions created there work in their own session-<id> subfolder.')
        }
        lines.push((value.isolatedPaths?.length ?? 0) === 0
          ? 'No directory currently isolates its sessions.'
          : `Isolating directories:\n${value.isolatedPaths.map(p => `- ${p}`).join('\n')}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const action = args?.action

      if (action === 'gc') {
        const cleaned = await api.cleanOrphans()
        return { action, cleanedCount: cleaned.length, isolatedPaths: api.list() }
      }

      if (action === 'list') {
        return { action, isolatedPaths: api.list() }
      }

      const base = sessionWorkspace(exec)
      const requested = resolveToolPath(args?.path, base)
      if (requested === undefined) {
        throw new Error('session_isolation needs an absolute path (or a calling session) for this action')
      }
      // A session inside an isolating Workspace reports on the Workspace itself.
      const path = (args?.path === undefined || args?.path === '') ? (iso.ownerOf?.(requested) ?? requested) : requested

      if (action === 'status') {
        const state = typeof api.stateOfPath === 'function'
          ? await api.stateOfPath(path)
          : {
              effective: await api.isIsolatedPath(path),
              markerWritten: await api.isIsolatedPath(path),
              verified: false,
              hookReady: true,
            }
        return {
          action,
          path: state.path ?? path,
          isolates: state.effective === true,
          markerWritten: state.markerWritten === true,
          effective: state.effective === true,
          verified: state.verified === true,
          hookReady: state.hookReady === true,
          isolatedPaths: api.list(),
        }
      }

      if (action === 'enable' || action === 'disable') {
        if (!api.workspacePaths().includes(path)) {
          throw new Error(`session_isolation only changes registered workspace directories; ${path} is not one`)
        }
        const result = await api.setIsolatedPath(path, action === 'enable')
        return {
          action,
          path: result.path,
          isolates: result.effective === true,
          markerWritten: result.markerWritten === true,
          effective: result.effective === true,
          verified: result.verified === true,
          hookReady: result.hookReady === true,
          isolatedPaths: api.list(),
        }
      }

      throw new Error(`session_isolation: unknown action ${JSON.stringify(action)}`)
    },
  })
}
