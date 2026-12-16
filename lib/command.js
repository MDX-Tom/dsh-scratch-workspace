/**
 * Slash commands for DeepSeek Harness (DSH) chat composer:
 * - /scratch [status|enable|disable|gc]
 * - /isolate [status|enable|disable|gc]
 * @module dsh-scratch-workspace/lib/command
 */

import { serviceOf } from './host.js'

/**
 * Register human-facing slash commands for the chat input box.
 * @param ctx - Cordis context.
 * @param iso - shared isolation state.
 * @param api - public isolation API.
 * @returns disposer removing command registrations.
 */
export function registerCommands(ctx, iso, api) {
  const commands = serviceOf(ctx, 'commands')
  if (!commands || typeof commands.register !== 'function') {
    return () => {}
  }

  const handler = async (invocation) => {
    const rawInput = invocation?.rawInput?.trim() ?? ''
    const args = rawInput.split(/\s+/).filter(Boolean)
    const action = args[0]?.toLowerCase() ?? 'status'

    const session = invocation?.agent?.session
    const sessionCwd = session?.header?.cwd
    const sessionId = session?.id
    const defaultPath = iso.defaultPath?.()

    const parentRoot = sessionCwd
      ? (iso.ownerOf(sessionCwd) ?? sessionCwd)
      : (defaultPath ?? iso.roots()[0])
    const isDefault = parentRoot !== undefined && parentRoot === defaultPath

    try {
      if (action === 'status') {
        const isIso = parentRoot ? await api.isIsolatedPath(parentRoot) : false
        const sessionPath = sessionId ? (iso.sessionPath(sessionId) ?? sessionCwd) : sessionCwd
        const lines = [
          `📁 工作区隔离状态`,
          `- 母工作区：${parentRoot ?? '未知'}${isDefault ? '（默认工作区）' : ''}`,
          `- 隔离状态：${isIso ? '✅ 已开启' : '⚪ 未开启'}`,
          `- 当前会话目录：${sessionPath ?? '继承工作区'}`,
          `- 已隔离工作区数：${iso.roots().length}`,
          ``,
          `💡 可用操作：`,
          `- /scratch enable：开启当前工作区隔离`,
          `- /scratch disable：关闭当前工作区隔离${isDefault ? '（默认工作区会写入 .dsh-isolate-off 关闭自动隔离）' : ''}`,
          `- /scratch gc：立即清理空的废弃会话目录（有文件的目录永不删除）`,
        ]
        return { kind: 'success', text: lines.join('\n') }
      }

      if (action === 'enable' || action === 'disable') {
        if (!parentRoot) {
          return { kind: 'error', text: '无法识别当前会话所属工作区，请在工作区内执行。' }
        }
        const result = await api.setIsolatedPath(parentRoot, action === 'enable')
        const nowIsolates = await api.isIsolatedPath(parentRoot)
        if (nowIsolates !== result.isolates) {
          return {
            kind: 'error',
            text: `⚠️ 标记已更新，但工作区隔离状态仍为「${nowIsolates ? '已开启' : '未开启'}」：${parentRoot}`,
          }
        }
        return {
          kind: 'success',
          text: nowIsolates
            ? `✅ 已为工作区开启会话隔离：${parentRoot}\n后续新建会话将自动运行于专属 session-<id> 目录中（已有会话保持原目录）。`
            : `⚪ 已关闭工作区会话隔离：${parentRoot}${isDefault ? '\n（默认工作区已写入 .dsh-isolate-off；/scratch enable 可恢复）' : ''}`,
        }
      }

      if (action === 'gc') {
        const result = await api.cleanOrphans()
        const cleanedCount = result?.cleanedCount ?? (Array.isArray(result) ? result.length : 0)
        const scannedCount = result?.scannedCount ?? cleanedCount
        return {
          kind: 'success',
          text: `🧹 磁盘清理完成\n- 扫描目录项：${scannedCount} 个\n- 已回收空的废弃会话目录：${cleanedCount} 个\n- 含文件的目录不会被删除`,
        }
      }
    } catch (error) {
      return { kind: 'error', text: `操作失败：${error?.message ?? String(error)}` }
    }

    return {
      kind: 'error',
      text: `未知参数：${action}\n可用参数：status | enable | disable | gc`,
    }
  }

  const unregScratch = commands.register({
    definitionId: 'dsh-scratch-workspace:scratch',
    name: 'scratch',
    description: '会话隔离工作区管理：查看隔离状态、切换隔离或清理空的废弃目录',
    input: { hint: 'status | enable | disable | gc' },
    handler,
  })

  const unregIsolate = commands.register({
    definitionId: 'dsh-scratch-workspace:isolate',
    name: 'isolate',
    description: '/scratch 的别名：查看或切换当前工作区会话隔离状态',
    input: { hint: 'status | enable | disable | gc' },
    handler,
  })

  return () => {
    unregScratch?.()
    unregIsolate?.()
  }
}
