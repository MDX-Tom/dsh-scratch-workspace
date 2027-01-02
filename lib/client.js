/**
 * Browser UI for DSH Settings → Plugins: Workspace Isolation & Disk GC.
 */
window.__ModuleLoader__.load({
  id: 'dsh-scratch-workspace',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { useEffect, useState } = React

    const LIST_ROUTE = '/scratch-workspace/workspaces'
    const TOGGLE_ROUTE = '/scratch-workspace/toggle'
    const GC_ROUTE = '/scratch-workspace/gc'
    const EVENTS_ROUTE = '/scratch-workspace/events'

    const TEXT = {
      tab: '工作区隔离与清理',
      title: '工作区隔离与磁盘清理',
      intro: '开启隔离后，每个新会话都在独立的 session-<id> 子目录中运行。在 DSH 默认的「工作区写入」权限下，'
        + '该子目录同时是会话的写入边界：母工作区文件可读但不可写，并行会话不会相互覆盖；切换到「完全访问」时仅改变工作目录。'
        + '插件会自动回收空的废弃会话目录，含文件的目录永不删除。',
      empty: '当前没有已注册的工作区。请先在侧边栏打开项目目录。',
      loading: '读取中…',
      retry: '重试',
      ready: '已就绪 · 待新会话验证',
      verifiedOn: '已开启 · 已验证',
      markerOnly: '标记已写入 · 待生效',
      off: '未开启',
      enable: '开启隔离',
      disable: '关闭隔离',
      sessions: '会话',
      isolatedCount: (count) => `已启用隔离的工作区：${count}`,
      runGc: '立即清理空的废弃目录',
      gcRunning: '正在清理…',
      gcDone: (count) => `清理完成：已回收 ${count} 个空的废弃目录`,
      failed: (message) => `操作失败：${message}`,
      unavailable: '宿主未响应接口，请确认插件已加载。',
    }

    function isEffective(workspace) {
      return workspace?.effective === true || workspace?.isolates === true
    }

    function workspaceStateLabel(workspace) {
      if (isEffective(workspace)) return workspace?.verified === true ? TEXT.verifiedOn : TEXT.ready
      return workspace?.markerIsolated === true ? TEXT.markerOnly : TEXT.off
    }

    function workspaceStateText(workspace) {
      if (isEffective(workspace)) {
        return workspace?.verified === true
          ? '✅ 已启用，并已由新会话验证'
          : '🟡 已启用，等待新会话验证'
      }
      return workspace?.markerIsolated === true
        ? '🟡 标记已写入，当前进程尚未生效'
        : '⚪ 未开启'
    }

    function workspaceBadge(workspace) {
      if (isEffective(workspace)) return workspace?.verified === true ? '已验证' : '待验证'
      return workspace?.markerIsolated === true ? '待生效' : '未开启'
    }

    function errorMessage(cause) {
      const message = cause?.message ?? String(cause)
      if (/Failed to fetch|NetworkError|Load failed/i.test(message)) return TEXT.unavailable
      return message
    }

    async function fetchState() {
      const response = await fetch(LIST_ROUTE, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
      return await response.json()
    }

    async function toggle(workspaceId, enabled) {
      const response = await fetch(TOGGLE_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ workspaceId, enabled }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload?.error ?? `${response.status} ${response.statusText}`)
      return payload
    }

    async function triggerGc() {
      const response = await fetch(GC_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload?.error ?? `${response.status} ${response.statusText}`)
      return payload
    }

    const styles = {
      root: { padding: '4px 0 24px', color: 'var(--dsw-alias-label-primary)', fontSize: 13, lineHeight: 1.6 },
      title: { margin: '0 0 6px', fontSize: 14, fontWeight: 600 },
      intro: { margin: '0 0 16px', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
      toolbar: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        margin: '0 0 12px',
        padding: '8px 12px',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: 8,
      },
      summary: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 },
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 0',
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
      },
      main: { minWidth: 0, flex: 1 },
      name: { fontWeight: 500 },
      path: {
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: 12,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      state: { flex: 'none', color: 'var(--dsw-alias-label-secondary)', fontSize: 12, minWidth: 48, textAlign: 'right' },
      button: {
        flex: 'none',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-3)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 8,
        padding: '5px 12px',
      },
      gcButton: {
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-3)',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 6,
        padding: '4px 10px',
      },
      buttonBusy: { opacity: 0.6, cursor: 'default' },
      notice: { color: 'var(--dsw-alias-state-success-primary, #10b981)', fontSize: 12, margin: '8px 0 0' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, margin: '8px 0 0' },
      empty: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 },
    }

    function ScratchWorkspaceSettings() {
      const [state, setState] = useState(undefined)
      const [error, setError] = useState(undefined)
      const [notice, setNotice] = useState(undefined)
      const [busyId, setBusyId] = useState(undefined)
      const [gcBusy, setGcBusy] = useState(false)

      const load = () => {
        fetchState().then(
          (next) => { setState(next); setError(undefined) },
          (cause) => { setError(cause?.message ?? String(cause)) },
        )
      }

      useEffect(() => {
        load()
        // Refresh when the window regains focus instead of polling.
        const onVisible = () => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') load()
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', onVisible)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisible)
        }
        return () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onVisible)
          }
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisible)
          }
        }
      }, [])

      const apply = async (workspaceId, enabled) => {
        setBusyId(workspaceId)
        setNotice(undefined)
        setError(undefined)
        try {
          setState(await toggle(workspaceId, enabled))
        } catch (cause) {
          setError(errorMessage(cause))
          load()
        } finally {
          setBusyId(undefined)
        }
      }

      const handleGc = async () => {
        setGcBusy(true)
        setNotice(undefined)
        setError(undefined)
        try {
          const res = await triggerGc()
          setNotice(TEXT.gcDone(res.cleanedCount ?? 0))
        } catch (cause) {
          setError(errorMessage(cause))
        } finally {
          setGcBusy(false)
        }
      }

      const workspaces = state?.workspaces ?? []

      return React.createElement(
        'div',
        { style: styles.root },
        React.createElement('h3', { style: styles.title }, TEXT.title),
        React.createElement('p', { style: styles.intro }, TEXT.intro),
        React.createElement(
          'div',
          { style: styles.toolbar },
          React.createElement(
            'span',
            { style: styles.summary },
            state ? TEXT.isolatedCount(state.isolatedCount ?? 0) : TEXT.loading,
          ),
          React.createElement(
            'span',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            React.createElement(
              'button',
              { type: 'button', style: styles.gcButton, onClick: load },
              '刷新状态',
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                style: gcBusy ? { ...styles.gcButton, ...styles.buttonBusy } : styles.gcButton,
                disabled: gcBusy,
                onClick: handleGc,
              },
              gcBusy ? TEXT.gcRunning : TEXT.runGc,
            ),
          ),
        ),
        notice ? React.createElement('p', { style: styles.notice }, notice) : null,
        error ? React.createElement(
          'p',
          { style: styles.error },
          TEXT.failed(error),
          React.createElement('button', {
            type: 'button',
            style: { ...styles.button, marginLeft: 8 },
            onClick: load,
          }, TEXT.retry),
        ) : null,
        state !== undefined && workspaces.length === 0
          ? React.createElement('p', { style: styles.empty }, TEXT.empty)
          : null,
        workspaces.map((workspace) => React.createElement(
          'div',
          { key: workspace.workspaceId, style: styles.row },
          React.createElement(
            'div',
            { style: styles.main },
            React.createElement('div', { style: styles.name }, workspace.title),
            React.createElement('div', { style: styles.path, title: workspace.path }, workspace.path),
          ),
          React.createElement(
            'span',
            { style: styles.state },
            `${TEXT.sessions} ${workspace.sessionCount} · ${workspaceStateLabel(workspace)}`,
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: busyId === workspace.workspaceId
                ? { ...styles.button, ...styles.buttonBusy }
                : styles.button,
              disabled: busyId === workspace.workspaceId,
              onClick: () => { void apply(workspace.workspaceId, !isEffective(workspace)) },
            },
            isEffective(workspace) ? TEXT.disable : TEXT.enable,
          ),
        )),
      )
    }

    /**
     * DSH 0.4 renders `plugins.row.config` as a one-line summary fallback and
     * as the row's configuration page. The bundle already has a localized
     * description, so only the page view renders controls.
     */
    function ScratchWorkspacePage(props) {
      if (props?.view === 'summary') return null
      return React.createElement(ScratchWorkspaceSettings)
    }

    const inject = ['slots']

    const FEEDBACK_AUTO_DISMISS_MS = 12000
    const feedbackBySession = new Map()
    const feedbackTimers = new Map()
    const feedbackListeners = new Set()

    function emitFeedback(sessionId) {
      for (const listener of feedbackListeners) {
        try {
          listener(sessionId)
        } catch {}
      }
    }

    function clearFeedback(sessionId) {
      const timer = feedbackTimers.get(sessionId)
      if (timer !== undefined) {
        clearTimeout(timer)
        feedbackTimers.delete(sessionId)
      }
      if (feedbackBySession.delete(sessionId)) {
        emitFeedback(sessionId)
      }
    }

    function clearAllFeedback() {
      for (const timer of feedbackTimers.values()) {
        clearTimeout(timer)
      }
      feedbackTimers.clear()
      const ids = Array.from(feedbackBySession.keys())
      feedbackBySession.clear()
      for (const id of ids) emitFeedback(id)
    }

    function showFeedback(sessionId, entry) {
      if (!sessionId || !entry || !entry.text) return
      const prevTimer = feedbackTimers.get(sessionId)
      if (prevTimer !== undefined) clearTimeout(prevTimer)
      feedbackBySession.set(sessionId, {
        title: entry.title || '/scratch',
        kind: entry.kind === 'error' ? 'error' : 'success',
        text: String(entry.text),
      })
      emitFeedback(sessionId)
      if (typeof setTimeout === 'function') {
        const timer = setTimeout(() => {
          feedbackTimers.delete(sessionId)
          if (feedbackBySession.delete(sessionId)) emitFeedback(sessionId)
        }, entry.durationMs ?? FEEDBACK_AUTO_DISMISS_MS)
        feedbackTimers.set(sessionId, timer)
      }
    }

    function getSessionsService(ctx) {
      try {
        return typeof ctx?.get === 'function' ? ctx.get('sessions', false) : ctx?.sessions
      } catch {
        return undefined
      }
    }

    function isBlankSession(ctx, sessionId) {
      try {
        const sessions = getSessionsService(ctx)
        const snap = sessions?.binding?.(sessionId)?.session?.getSnapshot?.()
        if (typeof snap?.blank === 'boolean') return snap.blank
        const summary = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
        if (typeof summary?.blank === 'boolean') return summary.blank
      } catch {}
      // Fallback for hosts whose session services expose no `blank` flag: the
      // Hero composer is on screen. When the DOM names the session it belongs
      // to, it must be this one; otherwise the page-level signal is used.
      try {
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
          const hero = document.querySelector('[data-phase="hero"]')
          if (hero === null) return false
          const owner = typeof hero.closest === 'function' ? hero.closest('[data-session-id]') : null
          const ownerId = owner?.getAttribute?.('data-session-id')
          return ownerId === undefined || ownerId === null || ownerId === sessionId
        }
      } catch {}
      return false
    }

    function resolveSessionCwd(ctx, sessionId) {
      try {
        const sessions = getSessionsService(ctx)
        const summary = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
        if (typeof summary?.cwd === 'string' && summary.cwd !== '') return summary.cwd
      } catch {}
      return undefined
    }

    function sessionTitleOf(row) {
      if (!row || typeof row !== 'object') return ''
      if (typeof row.title === 'string' && row.title !== '') return row.title
      const projected = row.projectionValues?.title
      return typeof projected === 'string' ? projected : ''
    }

    function refreshSessionList(sessions) {
      let refresh
      try {
        if (typeof sessions?.refresh === 'function') refresh = () => sessions.refresh()
        else if (typeof sessions?.manager?.refreshList === 'function') refresh = () => sessions.manager.refreshList()
      } catch {}
      if (typeof refresh !== 'function') return undefined
      try {
        const pending = refresh()
        return pending && typeof pending.then === 'function' ? pending : Promise.resolve()
      } catch {
        return undefined
      }
    }

    /**
     * DSH desktop runs the client over dsh-app:// and bridges only fetch, not
     * EventSource. Watch the client session-list store for title changes and
     * refresh the authoritative list once the host has had time to rename the
     * session folder. A second delayed refresh covers a rename that finishes
     * just after the first list pull; refreshes are coalesced and never poll.
     */
    function installSessionListSync(ctx) {
      let disposed = false
      let timer = null
      let followUpTimer = null
      let refreshInFlight = false
      let queued = false
      let seeded = false
      let titles = new Map()
      let source = null

      const clearTimers = () => {
        if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer)
        if (followUpTimer !== null && typeof clearTimeout === 'function') clearTimeout(followUpTimer)
        timer = null
        followUpTimer = null
      }

      const runRefresh = () => {
        if (disposed || refreshInFlight) {
          if (!disposed) queued = true
          return
        }
        const sessions = getSessionsService(ctx)
        const pending = refreshSessionList(sessions)
        if (!pending) return
        refreshInFlight = true
        Promise.resolve(pending).catch(() => {}).then(() => {
          refreshInFlight = false
          if (disposed) return
          if (queued) {
            queued = false
            scheduleRefresh(250)
          }
        })
      }

      const scheduleRefresh = (delay) => {
        if (disposed) return
        if (typeof setTimeout !== 'function') {
          runRefresh()
          return
        }
        if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          runRefresh()
        }, delay)
      }

      const afterTitleChange = () => {
        if (disposed) return
        if (typeof setTimeout !== 'function') {
          runRefresh()
          return
        }
        scheduleRefresh(220)
        if (followUpTimer !== null && typeof clearTimeout === 'function') clearTimeout(followUpTimer)
        followUpTimer = setTimeout(() => {
          followUpTimer = null
          runRefresh()
        }, 1000)
      }

      const inspect = () => {
        if (disposed) return
        let snapshot
        try {
          snapshot = getSessionsService(ctx)?.list?.getSnapshot?.()
        } catch {
          snapshot = undefined
        }
        const byId = snapshot?.byId
        if (!byId || typeof byId !== 'object') return
        const rows = Object.entries(byId)
        if (!seeded) {
          // Wait for the first authoritative list before seeding, so baseline
          // rows do not look like title changes.
          if (snapshot.phase === 'pending' && rows.length === 0) return
          seeded = true
          titles = new Map(rows.map(([id, row]) => [id, sessionTitleOf(row)]))
          return
        }
        let changed = false
        const nextTitles = new Map()
        for (const [id, row] of rows) {
          const title = sessionTitleOf(row)
          nextTitles.set(id, title)
          const previous = titles.get(id)
          if (title !== '' && previous !== title && typeof row?.cwd === 'string' && row.cwd !== '') {
            changed = true
          }
        }
        titles = nextTitles
        if (changed) afterTitleChange()
      }

      let unsubscribe = null
      try {
        const sessions = getSessionsService(ctx)
        if (typeof sessions?.list?.subscribe === 'function') {
          unsubscribe = sessions.list.subscribe(inspect)
        }
      } catch {}
      inspect()
      // One initial reconciliation recovers sessions already renamed before
      // this client half loaded, regardless of how many renames happened.
      scheduleRefresh(350)

      // Browser deployments (plain HTTP/HTTPS) additionally get an immediate
      // invalidation event after the host finishes a rename. Desktop's
      // EventSource would resolve against file://, so it is skipped there.
      try {
        const protocol = typeof location !== 'undefined' && location ? location.protocol : undefined
        const eventSourceAllowed = protocol === undefined || protocol === 'http:' || protocol === 'https:'
        if (eventSourceAllowed && typeof EventSource === 'function') {
          source = new EventSource(EVENTS_ROUTE)
          const onRenamed = () => {
            afterTitleChange()
          }
          if (typeof source.addEventListener === 'function') {
            source.addEventListener('session-renamed', onRenamed)
          } else {
            source.onmessage = onRenamed
          }
        }
      } catch {}

      return () => {
        disposed = true
        clearTimers()
        try { unsubscribe?.() } catch {}
        try { source?.close?.() } catch {}
      }
    }

    /**
     * The Workspace that contains `cwd` (nearest ancestor). Without a match the
     * result is undefined — never a guess — so a toggle can only ever target
     * the Workspace the session really belongs to.
     */
    function findMatchingWorkspace(workspaces, cwd) {
      if (!Array.isArray(workspaces) || workspaces.length === 0 || !cwd) return undefined
      let best = undefined
      for (const ws of workspaces) {
        if (!ws?.path) continue
        if (cwd === ws.path || cwd.startsWith(`${ws.path}/`) || cwd.startsWith(`${ws.path}\\`)) {
          if (!best || ws.path.length > best.path.length) best = ws
        }
      }
      return best
    }

    function formatWorkspaceStatus(state, currentWs, sessionCwd) {
      const workspaces = state?.workspaces ?? []
      const isolatedCount = state?.isolatedCount ?? workspaces.filter(w => w.isolates).length
      const lines = [
        '📁 工作区隔离状态 (dsh-scratch-workspace)',
        `- 当前工作区：${currentWs ? `${currentWs.title} (${currentWs.path})` : '未识别'}`,
        `- 隔离状态：${currentWs ? workspaceStateText(currentWs) : '未知'}`,
        `- 当前会话路径：${sessionCwd ?? '未知（尚未创建会话）'}`,
        `- 已启用隔离的工作区数：${isolatedCount} / ${workspaces.length}`,
      ]
      return lines.join('\n')
    }

    function buildScratchPopupOptions(state, sessionCwd) {
      const workspaces = state?.workspaces ?? []
      const currentWs = findMatchingWorkspace(workspaces, sessionCwd)
      const currentGroup = {
        name: 'current',
        label: currentWs ? `当前工作区 · ${currentWs.title}` : '当前工作区',
      }
      const gcGroup = { name: 'maintenance', label: '磁盘清理' }
      const othersGroup = { name: 'others', label: '其他工作区' }
      const rows = []

      rows.push({
        id: 'action:status',
        label: '查看当前隔离状态',
        detail: currentWs
          ? `${currentWs.title} · ${workspaceStateLabel(currentWs)}（已启用 ${state?.isolatedCount ?? 0} 个工作区）`
          : `已启用 ${state?.isolatedCount ?? 0} 个工作区`,
        group: currentGroup,
      })

      if (currentWs) {
        const effective = isEffective(currentWs)
        rows.push({
          id: `toggle:${currentWs.workspaceId}:${effective ? '0' : '1'}`,
          label: effective ? `关闭「${currentWs.title}」工作区隔离` : `开启「${currentWs.title}」工作区隔离`,
          detail: currentWs.path,
          badge: workspaceBadge(currentWs),
          active: true,
          group: currentGroup,
        })
      }

      rows.push({
        id: 'action:gc',
        label: '立即清理空的废弃目录 (/scratch gc)',
        detail: '回收空的 session-<id> 目录，含文件的目录永不删除',
        group: gcGroup,
      })

      for (const ws of workspaces) {
        if (currentWs && ws.workspaceId === currentWs.workspaceId) continue
        const effective = isEffective(ws)
        rows.push({
          id: `toggle:${ws.workspaceId}:${effective ? '0' : '1'}`,
          label: `${effective ? '关闭' : '开启'}「${ws.title}」隔离`,
          detail: ws.path,
          badge: workspaceBadge(ws),
          group: othersGroup,
        })
      }

      return rows
    }

    const overlayStyles = {
      card: {
        position: 'absolute',
        bottom: 'calc(100% + 6px)',
        left: 0,
        right: 0,
        zIndex: 100,
        boxSizing: 'border-box',
        borderRadius: 10,
        padding: '10px 12px',
        background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base))',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        boxShadow: 'var(--dsw-elevation-prominent)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        lineHeight: 1.55,
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        marginBottom: 6,
      },
      title: {
        fontWeight: 600,
        fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
      },
      titleError: {
        fontWeight: 600,
        fontSize: 12,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      closeBtn: {
        font: 'inherit',
        fontSize: 11,
        cursor: 'pointer',
        padding: '2px 7px',
        borderRadius: 6,
        border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      body: {
        margin: 0,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, Menlo, monospace)',
        fontSize: 11.5,
        color: 'var(--dsw-alias-label-secondary)',
        maxHeight: 240,
        overflowY: 'auto',
      },
    }

    function ScratchFeedbackOverlay({ sessionId }) {
      const [entry, setEntry] = useState(() => feedbackBySession.get(sessionId) ?? null)

      useEffect(() => {
        setEntry(feedbackBySession.get(sessionId) ?? null)
        const onChange = (changedId) => {
          if (changedId === sessionId) {
            setEntry(feedbackBySession.get(sessionId) ?? null)
          }
        }
        feedbackListeners.add(onChange)
        return () => {
          feedbackListeners.delete(onChange)
        }
      }, [sessionId])

      if (!entry) return null

      return React.createElement(
        'div',
        { style: overlayStyles.card, role: 'status', 'data-dsh-scratch-feedback': '1' },
        React.createElement(
          'div',
          { style: overlayStyles.header },
          React.createElement(
            'span',
            { style: entry.kind === 'error' ? overlayStyles.titleError : overlayStyles.title },
            entry.title,
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: overlayStyles.closeBtn,
              onClick: () => clearFeedback(sessionId),
            },
            '关闭',
          ),
        ),
        React.createElement('pre', { style: overlayStyles.body }, entry.text),
      )
    }

    function createPopupSpec(ctx) {
      let lastState = null

      async function handleSelect(option, sid) {
        const cwd = resolveSessionCwd(ctx, sid)
        if (option.id === 'action:status') {
          const state = lastState ?? await fetchState()
          const currentWs = findMatchingWorkspace(state?.workspaces ?? [], cwd)
          showFeedback(sid, {
            title: '/scratch status',
            text: formatWorkspaceStatus(state, currentWs, cwd),
          })
          return
        }
        if (option.id === 'action:gc') {
          const res = await triggerGc()
          showFeedback(sid, {
            title: '/scratch gc',
            text: `🧹 磁盘清理完成\n- 已回收空的废弃会话目录：${res?.cleanedCount ?? 0} 个\n- 含文件的目录不会被删除`,
          })
          return
        }
        if (option.id.startsWith('toggle:')) {
          const rest = option.id.slice('toggle:'.length)
          const splitAt = rest.lastIndexOf(':')
          if (splitAt === -1) return
          const workspaceId = rest.slice(0, splitAt)
          const enabled = rest.slice(splitAt + 1) === '1'
          const nextState = await toggle(workspaceId, enabled)
          lastState = nextState
          const targetWs = (nextState?.workspaces ?? []).find(w => w.workspaceId === workspaceId)
          const toggleState = nextState?.toggle?.workspaceId === workspaceId ? nextState.toggle : undefined
          const label = targetWs ? `${targetWs.title} (${targetWs.path})` : workspaceId
          const effective = toggleState ? toggleState.effective === true : isEffective(targetWs)
          const verified = toggleState ? toggleState.verified === true : targetWs?.verified === true
          const markerWritten = toggleState ? toggleState.markerWritten === true : targetWs?.markerIsolated === true
          let kind = 'success'
          let text
          if (enabled) {
            if (effective) {
              text = `✅ 已启用工作区会话隔离：${label}\n后续新建会话将使用专属 session-<id> 目录（已有会话保持原目录）；${verified ? '该工作区已有新会话验证。' : '等待首个隔离会话创建并验证。'}`
            } else {
              kind = 'error'
              text = markerWritten
                ? `🟡 隔离标记已写入，但当前进程尚未生效：${label}\n在生效前不会显示“已开启”；请刷新设置页或重试。`
                : `❌ 未能启用会话隔离：${label}`
            }
          } else if (effective) {
            kind = 'error'
            text = `⚠️ 隔离标记已更新，但当前进程仍显示隔离生效：${label}\n未显示为已关闭；请刷新状态后再新建会话。`
          } else {
            text = `⚪ 已关闭工作区会话隔离：${label}`
          }
          showFeedback(sid, {
            title: enabled ? '/scratch enable' : '/scratch disable',
            kind,
            text,
          })
        }
      }

      return {
        kind: 'popupSelect',
        searchLabels: () => ({
          placeholder: '选择工作区隔离操作或执行磁盘清理…',
          empty: '暂无已注册的工作区',
          noResults: '未找到匹配的操作',
        }),
        options: async (session) => {
          const state = await fetchState()
          lastState = state
          const cwd = resolveSessionCwd(ctx, session?.sessionId)
          return buildScratchPopupOptions(state, cwd)
        },
        onSelect: async (option, session) => {
          const sid = session?.sessionId
          if (!option || typeof option.id !== 'string') return
          try {
            await handleSelect(option, sid)
          } catch (cause) {
            showFeedback(sid, {
              title: '/scratch',
              kind: 'error',
              text: `操作失败：${cause?.message ?? String(cause)}`,
            })
          }
        },
      }
    }

    function apply(ctx) {
      const disposeTab = ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: 'dsh-scratch-workspace#scratch-workspace',
      }, ScratchWorkspacePage))

      let disposeSessionSync = null
      try {
        if (getSessionsService(ctx)) {
          disposeSessionSync = installSessionListSync(ctx)
        } else if (typeof ctx?.inject === 'function') {
          ctx.inject(['sessions'], (scope) => {
            if (disposeSessionSync === null) disposeSessionSync = installSessionListSync(scope)
            if (typeof scope?.effect === 'function') {
              scope.effect(() => () => {
                disposeSessionSync?.()
                disposeSessionSync = null
              })
            }
          })
        }
      } catch {}

      let disposeOverlay = null
      try {
        disposeOverlay = ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'scratch-workspace-feedback',
          order: 26,
          inject: sessionId => ({ sessionId }),
        }, ScratchFeedbackOverlay))
      } catch {}

      const disposeDecorations = []
      const attachDecorations = (targetCtx, commandUi) => {
        if (!commandUi || typeof commandUi.decorate !== 'function') return
        const ui = createPopupSpec(ctx)
        for (const cmdName of ['scratch', 'isolate']) {
          try {
            const registerOne = () => commandUi.decorate({
              name: cmdName,
              available: () => true,
              ui,
            })
            if (typeof targetCtx?.effect === 'function' && targetCtx !== ctx) {
              targetCtx.effect(registerOne)
            } else {
              const off = registerOne()
              if (typeof off === 'function') disposeDecorations.push(off)
            }
          } catch {}
        }
      }

      const directCommandUi = typeof ctx?.get === 'function' ? ctx.get('commandUi', false) : ctx?.commandUi
      if (directCommandUi) {
        attachDecorations(ctx, directCommandUi)
      } else if (typeof ctx?.inject === 'function') {
        ctx.inject(['commandUi'], (scope) => {
          const uiSvc = typeof scope?.get === 'function' ? scope.get('commandUi', false) : scope?.commandUi
          attachDecorations(scope, uiSvc)
        })
      }

      const offCommandExecuted = typeof ctx?.on === 'function'
        ? ctx.on('command/executed', (sessionId, cmdName, result) => {
            if (cmdName !== 'scratch' && cmdName !== 'isolate') return
            if (!isBlankSession(ctx, sessionId)) return
            if (result?.text) {
              showFeedback(sessionId, {
                title: `/${cmdName}`,
                kind: result.kind,
                text: result.text,
              })
            }
          })
        : null

      ctx.effect?.(() => () => {
        disposeSessionSync?.()
        offCommandExecuted?.()
        for (const off of disposeDecorations.splice(0)) {
          try {
            off()
          } catch {}
        }
        disposeOverlay?.()
        disposeTab?.()
        clearAllFeedback()
      })
    }

    exports.apply = apply
    exports.inject = inject
    exports.buildScratchPopupOptions = buildScratchPopupOptions
    return module.exports
  },
})
