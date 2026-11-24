/**
 * 工作删除插件 —— Client 侧
 *
 * 位置：侧边栏底部「迁移」按钮右边（sidebar.footer.action，order 30）。
 * 流程：选工作 → 核对清单 → 输入标题确认 → 删除。
 *
 * 与 Host 的通道：
 *   1. 同源 fetch POST /plugin-http/dsh-work-deleter（Desktop 窗口走的就是本机 Host）
 *   2. 万一 Host 没开 webserver（Pages 静态页面 / file: 页面），退回命令桥
 *      /workdel-bridge {tool,payload}（与「迁移」插件同款）。命令桥按设计会在当前
 *      会话里留一条命令回执，所以只当备用。
 */

window.__ModuleLoader__.load({
  id: '@iridensity_gray/dsh-work-deleter',
  factory (require) {
    const React = require('react')
    const h = React.createElement
    const ROUTE = '/plugin-http/dsh-work-deleter'
    const BRIDGE = 'workdel-bridge'

    // ---------------------------------------------------------------------
    // 状态下限：一个面板、一份表单、一份数据
    // ---------------------------------------------------------------------

    const listeners = new Set()
    let state = {
      open: false,
      mode: 'delete',      // delete | restore
      step: 'pick',        // pick | confirm | done
      busy: '',
      error: '',
      // 删除
      list: null,
      selected: {},        // id -> true，多选
      plans: [],           // previewMany 结果
      typed: '',           // 用户手打的确认词
      result: null,        // removeMany 结果
      showAll: false,
      // 恢复
      backups: null,       // listBackups 结果
      selectedBackups: {},
      restorePlans: [],
      targetPath: '',      // 留空 = 用备份记录的原路径
      merge: false,        // 目标已存在时是否合并覆盖
      restoreResult: null
    }

    function getState () { return state }
    function setState (patch) {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
      for (const fn of listeners) fn()
    }
    function subscribe (fn) { listeners.add(fn); return () => listeners.delete(fn) }
    function useStore () {
      return React.useSyncExternalStore
        ? React.useSyncExternalStore(subscribe, getState, getState)
        : getState()
    }

    function reset () {
      setState({
        open: false, mode: 'delete', step: 'pick', busy: '', error: '', selected: {},
        plans: [], typed: '', result: null,
        backups: null, selectedBackups: {}, restorePlans: [], targetPath: '', merge: false, restoreResult: null
      })
    }

    /** 切模式时把两种流程的状态都清干净，避免串味。 */
    function switchMode (mode) {
      setState({
        mode, step: 'pick', busy: '', error: '', typed: '',
        selected: {}, plans: [], result: null,
        selectedBackups: {}, restorePlans: [], targetPath: '', merge: false, restoreResult: null
      })
    }

    /** 当前选中的 id 列表（保持列表顺序，便于阅读）。 */
    function selectedIds (s) {
      const list = (s.list && s.list.workspaces) || []
      return list.filter((w) => s.selected[w.id]).map((w) => w.id)
    }

    /** 当前选中的备份 id 列表（保持列表顺序）。 */
    function selectedBackupIds (s) {
      const list = s.backups || []
      return list.filter((b) => s.selectedBackups[b.id]).map((b) => b.id)
    }

    /** 恢复时要求手打的确认词：单个用备份里的标题，多个用「恢复」。 */
    function restoreNeedTyped (plans) {
      if (!plans || plans.length !== 1) return '恢复'
      const plan = plans[0]
      return (plan.record && plan.record.title) ||
        ((plan.originalPath) ? String(plan.originalPath).split(/[\\/]/).pop() : '恢复')
    }

    /** 备份时间：优先用 manifest 的 ISO 时间，退化成目录名里的时间戳。 */
    function formatWhen (value) {
      const raw = String(value || '')
      const iso = Date.parse(raw)
      if (!Number.isNaN(iso)) {
        const d = new Date(iso)
        const p = (n) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
      }
      const m = /backup-(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(raw)
      return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : raw
    }

    /** 面板里实际显示的行：默认隐藏「目录和会话都没了」的空壳登记。 */
    function visibleRows (s) {
      const list = (s.list && s.list.workspaces) || []
      return list.filter((w) => s.showAll || w.dirExists || w.sessionCount > 0)
    }

    // ---------------------------------------------------------------------
    // 与 Host 通信
    // ---------------------------------------------------------------------

    let transport = null // 'http' | 'bridge'

    function currentSessionId (ctx) {
      try {
        const sessions = ctx.sessions
        if (!sessions) return null
        if (sessions.list && typeof sessions.list.getSnapshot === 'function') {
          const snap = sessions.list.getSnapshot()
          const ids = snap && snap.order ? snap.order : Object.keys((snap && snap.byId) || {})
          if (ids && ids.length) return ids[0]
        }
        if (typeof sessions.current === 'function') {
          const cur = sessions.current()
          if (cur) return typeof cur === 'string' ? cur : cur.id
        }
        const cur = sessions.current
        if (typeof cur === 'string') return cur
        if (cur && cur.id) return cur.id
      } catch { /* 忽略 */ }
      return null
    }

    function extractText (value) {
      if (!value) return ''
      if (typeof value === 'string') return value
      if (value.result) {
        const inner = extractText(value.result)
        if (inner) return inner
      }
      if (typeof value.text === 'string') return value.text
      if (Array.isArray(value)) {
        for (const item of value) {
          const t = extractText(item)
          if (t) return t
        }
      }
      return ''
    }

    function call (ctx, tool, payload) {
      if (transport !== 'bridge') {
        return callHttp(tool, payload).catch((error) => {
          // 只有「根本没连上」才退到命令桥；Host 明确拒绝的错误必须原样上报。
          if (error && error.transportFailed) {
            transport = 'bridge'
            return callBridge(ctx, tool, payload)
          }
          throw error
        }).then((result) => { if (transport === null) transport = 'http'; return result })
      }
      return callBridge(ctx, tool, payload)
    }

    async function callHttp (tool, payload) {
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tool, payload })
        })
      } catch (error) {
        const failure = new Error('连不上删除服务（' + String(error && error.message ? error.message : error) + '）')
        failure.transportFailed = true
        throw failure
      }
      if (!response.ok) {
        const failure = new Error('Host 返回 HTTP ' + response.status)
        failure.transportFailed = response.status === 404 || response.status >= 500
        throw failure
      }
      let body
      try {
        body = await response.json()
      } catch {
        const failure = new Error('Host 返回的内容不是 JSON')
        failure.transportFailed = true
        throw failure
      }
      if (!body || body.ok !== true) throw new Error((body && body.error) || '执行失败')
      return body.data
    }

    async function callBridge (ctx, tool, payload) {
      const sessionId = currentSessionId(ctx)
      if (!sessionId) throw new Error('没有活动会话，删除面板无法执行（请先打开任意会话再试）')
      let res
      try {
        res = await ctx.remote.commands.execute(sessionId, `/${BRIDGE} ${JSON.stringify({ tool, payload })}`, [])
      } catch (error) {
        throw new Error('调用失败：' + String(error && error.message ? error.message : error))
      }
      if (!res) throw new Error('命令没有返回结果')
      if (res.ok === false) throw new Error('命令被拒绝')
      const text = extractText(res.value)
      if (!text) throw new Error('命令没有输出')
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('Host 返回的内容无法解析')
      }
      if (!parsed || parsed.ok !== true) throw new Error((parsed && parsed.error) || '执行失败')
      return parsed.data
    }

    // ---------------------------------------------------------------------
    // 小工具
    // ---------------------------------------------------------------------

    function formatBytes (bytes) {
      const n = Number(bytes) || 0
      if (n < 1024) return n + ' B'
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
      if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
      return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    function shortPath (p, max = 62) {
      const s = String(p || '')
      if (s.length <= max) return s
      const tail = s.slice(-(max - 2))
      const cut = tail.indexOf('\\')
      return '…' + (cut >= 0 && cut < tail.length - 1 ? tail.slice(cut) : tail)
    }

    function Warning ({ children }) {
      return h('div', { className: 'dswd-note dswd-note-warn' }, children)
    }

    function useStyle () {
      React.useEffect(() => {
        if (document.querySelector('style[data-dswd], style#dswd-style')) return
        const el = document.createElement('style')
        el.setAttribute('data-dswd', '')
        el.textContent = CSS
        document.head.appendChild(el)
      }, [])
    }

    const CSS = `
.dswd-mask{position:fixed;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.42));z-index:9998;
  display:flex;align-items:center;justify-content:center;padding:24px}
.dswd-panel{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2329);
  border:1px solid var(--dsw-alias-border-l2,#e3e5e8);border-radius:12px;
  box-shadow:0 16px 48px rgba(0,0,0,.28);width:min(660px,100%);max-height:86vh;
  display:flex;flex-direction:column;font-size:13px;line-height:1.55;font-family:inherit}
.dswd-head{padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l2,#eee);
  display:flex;align-items:center;gap:8px}
.dswd-title{margin:0;font-size:15px;font-weight:600;flex:1}
.dswd-x{border:0;background:transparent;font-size:20px;line-height:1;cursor:pointer;
  color:var(--dsw-alias-label-tertiary,#5f6672);padding:2px 8px;border-radius:6px;font-family:inherit}
.dswd-x:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.dswd-body{padding:14px 18px;overflow:auto;flex:1}
.dswd-foot{padding:12px 18px;border-top:1px solid var(--dsw-alias-border-l2,#eee);
  display:flex;gap:8px;align-items:center;justify-content:flex-end}
.dswd-hint{color:var(--dsw-alias-label-tertiary,#5f6672);font-size:12px;margin-right:auto}
.dswd-btn{padding:6px 14px;border-radius:8px;cursor:pointer;font-size:13px;font-family:inherit;
  border:1px solid var(--dsw-alias-border-l3,#ccc);background:transparent;color:var(--dsw-alias-label-primary,#1f2329)}
.dswd-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.dswd-btn:disabled{opacity:.45;cursor:default}
.dswd-danger{background:var(--dsw-alias-state-error-primary,#d33);border-color:var(--dsw-alias-state-error-primary,#d33);
  color:var(--dsw-alias-label-on-color,#fff)}
.dswd-danger:hover{background:var(--dsw-alias-state-error-primary,#d33);opacity:.9}
.dswd-lb{font-weight:600;font-size:12px;color:var(--dsw-alias-label-secondary,#5f6672);
  margin:0 0 6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dswd-sec{margin-bottom:16px}
.dswd-list{border:1px solid var(--dsw-alias-border-l2,#e5e7ea);border-radius:10px;overflow:hidden;
  max-height:250px;overflow-y:auto}
.dswd-opt{display:flex;align-items:flex-start;gap:9px;padding:8px 10px;cursor:pointer;border-bottom:1px solid var(--dsw-alias-border-l1,#f0f1f3)}
.dswd-opt:last-child{border-bottom:0}
.dswd-opt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.dswd-opt[data-on="1"],.dswd-opt[aria-current="true"]{background:var(--dsw-alias-bg-layer-2,#f6f7f9);
  box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary,#2f6feb)}
.dswd-opt-main{flex:1;min-width:0}
.dswd-opt-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dswd-opt-path{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11.5px;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;direction:ltr}
.dswd-meta{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:11.5px;display:flex;gap:10px;flex-wrap:wrap;margin-top:2px}
.dswd-tag{padding:0 6px;border-radius:4px;font-size:11px;background:var(--dsw-alias-bg-layer-3,#eef0f2);
  color:var(--dsw-alias-label-secondary,#5f6672);white-space:nowrap}
.dswd-tag-err{background:var(--dsw-alias-state-error-secondary,#fbe9e9);color:var(--dsw-alias-state-error-primary,#c62828)}
.dswd-tag-warn{background:var(--dsw-alias-state-warn-tertiary,#fdf1dc);color:var(--dsw-alias-state-warn-primary,#8a5a00)}
.dswd-in{width:100%;padding:6px 9px;border-radius:7px;font-size:13px;font-family:inherit;box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l3,#ccc);background:var(--dsw-alias-bg-base,#fff);color:inherit}
.dswd-in:focus{outline:2px solid var(--dsw-alias-state-business-primary,#2f6feb);outline-offset:-1px}
.dswd-err{color:var(--dsw-alias-state-error-primary,#c62828);font-size:12px;margin:0 0 10px;white-space:pre-wrap}
.dswd-ok{color:var(--dsw-alias-state-success-primary,#2a8a3e);font-size:12.5px;margin:0 0 10px;white-space:pre-wrap}
.dswd-note{font-size:12px;padding:7px 10px;border-radius:8px;margin:6px 0 0;white-space:pre-wrap}
.dswd-note-warn{background:var(--dsw-alias-state-warn-tertiary,#fdf1dc);color:var(--dsw-alias-state-warn-label,#7a4f00)}
.dswd-note-info{background:var(--dsw-alias-bg-layer-2,#f4f6f8);color:var(--dsw-alias-label-secondary,#4b5563)}
.dswd-empty{color:var(--dsw-alias-label-tertiary,#6b7280);font-size:12px;padding:10px}
.dswd-kv{display:grid;grid-template-columns:76px 1fr;gap:1px 10px;font-size:12.5px}
.dswd-kv dt{color:var(--dsw-alias-label-tertiary,#6b7280)}
.dswd-kv dd{margin:0;word-break:break-all}
.dswd-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.dswd-seg{display:inline-flex;gap:2px;padding:2px;margin-bottom:10px;border-radius:9px;
  background:var(--dsw-alias-bg-layer-3,#eef0f2);align-self:flex-start}
.dswd-seg-btn{border:0;background:transparent;border-radius:7px;padding:4px 14px;font-size:12.5px;
  font-family:inherit;cursor:pointer;color:var(--dsw-alias-label-secondary,#5f6672)}
.dswd-seg-btn[data-on="1"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2329);
  box-shadow:0 1px 2px rgba(0,0,0,.12);font-weight:600}
.dswd-seg-btn:disabled{cursor:default;opacity:.6}
.dswd-steps{display:flex;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#6b7280);margin-bottom:12px}
.dswd-steps span[data-on="1"]{color:var(--dsw-alias-state-business-primary,#2f6feb);font-weight:600}
.dswd-spin{display:inline-block;width:11px;height:11px;margin-right:8px;vertical-align:-1px;
  border:2px solid var(--dsw-alias-border-l3,#c9ced6);border-top-color:var(--dsw-alias-state-business-primary,#2f6feb);
  border-radius:50%;animation:dswd-spin .8s linear infinite}
@keyframes dswd-spin{to{transform:rotate(360deg)}}
.dswd-warnbox{font-size:12.5px;line-height:1.6;white-space:pre-wrap}
.dswd-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px}
.dswd-danger-ghost{color:var(--dsw-alias-state-error-primary,#c62828);border-color:var(--dsw-alias-state-error-primary,#c62828)}
.dswd-copy{font-size:11px;padding:1px 7px;border-radius:6px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-l3,#ccc);background:transparent;color:inherit;margin-left:6px}
.dswd-copy:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
`

    // ---------------------------------------------------------------------
    // 侧边栏按钮
    // ---------------------------------------------------------------------

    function DeleteButton ({ wide, onClick }) {
      const s = useStore()
      // 危险动作用 hover/focus 变红给人「重量」；静止态与旁边的「提醒」「迁移」保持同一视觉层级。
      const [hot, setHot] = React.useState(false)
      return h('button', {
        type: 'button',
        'aria-label': '删除工作',
        'aria-expanded': s.open,
        onClick,
        onMouseEnter: () => setHot(true),
        onMouseLeave: () => setHot(false),
        onFocus: () => setHot(true),
        onBlur: () => setHot(false),
        title: '删除工作（工作目录 + 会话 + 登记）',
        style: {
          position: 'relative', display: 'flex', alignItems: 'center',
          justifyContent: wide ? 'flex-start' : 'center',
          gap: 8, width: wide ? 'auto' : '100%', height: 34,
          padding: wide ? '0 8px' : 0, flex: wide ? '1 1 0' : 'none',
          borderRadius: 10, border: 'none',
          background: hot ? 'var(--dsw-alias-state-error-secondary,#fdeceb)' : 'transparent',
          cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
          color: hot ? 'var(--dsw-alias-state-error-primary,#c62828)' : 'var(--dsw-alias-label-tertiary,#5f6672)'
        }
      },
      h('span', { style: { position: 'relative', display: 'inline-flex' } },
        h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
          h('path', {
            d: 'M5 7h14M10 7V5.5c0-.6.4-1 1-1h2c.6 0 1 .4 1 1V7M7 7l.8 11c0 .8.7 1.4 1.5 1.4h5.4c.8 0 1.5-.6 1.5-1.4L17 7',
            stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round'
          }),
          h('path', { d: 'M10.3 10.6v5.6M13.7 10.6v5.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))),
      wide ? h('span', { style: { flex: '0 0 auto', textAlign: 'left', whiteSpace: 'nowrap' } }, '删除') : null)
    }

    // ---------------------------------------------------------------------
    // 面板
    // ---------------------------------------------------------------------

    function Panel ({ onClose, callTool }) {
      // 注意：这个组件在 `!s.open` 时要返回 null，所以所有 hook 必须先无条件调用完，
      // 再判断是否渲染——否则 open 从 false 变 true 时 hook 数量变化，React 会直接抛错
      // （表现就是「点了按钮什么都没出现」，槽位里的组件崩溃后整块空白）。
      useStyle()
      const s = useStore()
      const busy = Boolean(s.busy)

      async function loadList () {
        setState({ busy: 'list', error: '' })
        try {
          const data = await callTool('list', {})
          const alive = new Set((data.workspaces || []).map((w) => w.id))
          setState((prev) => ({
            busy: '',
            list: data,
            // 列表变了：丢掉已经不存在的选中项，免得后面报「记录不存在」
            selected: Object.fromEntries(Object.entries(prev.selected).filter(([id]) => alive.has(id)))
          }))
        } catch (error) {
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      function toggle (id) {
        setState((prev) => {
          const row = ((prev.list && prev.list.workspaces) || []).find((w) => w.id === id)
          if (row && row.isSelf) return {} // 插件自身目录不允许选
          const next = { ...prev.selected }
          if (next[id]) delete next[id]
          else next[id] = true
          return { selected: next }
        })
      }

      function selectAll (on) {
        setState((prev) => {
          const rows = visibleRows(prev).filter((w) => !w.isSelf)
          const next = {}
          if (on) for (const w of rows) next[w.id] = true
          return { selected: next }
        })
      }

      /** Host 是否支持批量接口（旧版 Host 只认单个工作；重启后才会有批量）。 */
      function isUnknownTool (error) {
        const msg = String(error && error.message ? error.message : error)
        return /未知操作|unknown/i.test(msg)
      }

      // ---- 恢复流程 ------------------------------------------------------

      async function loadBackups () {
        setState({ busy: 'backups', error: '' })
        try {
          const data = await callTool('listBackups', {})
          const alive = new Set((data.backups || []).map((b) => b.id))
          setState((prev) => ({
            busy: '',
            backups: data.backups || [],
            // 备份可能被手动删掉：丢掉已经不存在的选中项
            selectedBackups: Object.fromEntries(
              Object.entries(prev.selectedBackups || {}).filter(([id]) => alive.has(id))
            )
          }))
        } catch (error) {
          // 旧 Host 还没有恢复接口：给一句能照做的提示，而不是原始报错。
          if (isUnknownTool(error)) {
            setState({
              busy: '',
              backups: [],
              error: '恢复功能需要重启一次 DSH 才能使用（Host 侧接口是新加的）。'
            })
            return
          }
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      function toggleBackup (id) {
        setState((prev) => {
          const next = { ...prev.selectedBackups }
          if (next[id]) delete next[id]
          else next[id] = true
          return { selectedBackups: next }
        })
      }

      function selectAllBackups (on) {
        setState((prev) => {
          const rows = (prev.backups || []).filter((b) => !b.problem)
          const next = {}
          if (on) for (const b of rows) next[b.id] = true
          return { selectedBackups: next }
        })
      }

      /** 进入恢复核对：1 个走单发（可改路径），多个走批量（回各自原路径）。 */
      async function goRestoreConfirm () {
        const ids = selectedBackupIds(s)
        if (!ids.length) { setState({ error: '请先勾选要恢复的备份' }); return }
        setState({ busy: 'restore', step: 'confirm', restorePlans: [], typed: '', error: '', restoreResult: null })
        try {
          let plans
          try {
            const data = await callTool('previewRestoreMany', { backupIds: ids })
            plans = data.plans || []
          } catch (error) {
            if (!isUnknownTool(error)) throw error
            plans = []
            for (const id of ids) {
              const one = await callTool('previewRestore', { backupId: id })
              plans.push(one)
            }
          }
          const only = plans.length === 1 ? plans[0] : null
          setState({ busy: '', restorePlans: plans, targetPath: only ? (only.target || '') : '' })
        } catch (error) {
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      async function refreshSingleRestorePlan () {
        const ids = selectedBackupIds(s)
        if (ids.length !== 1) return
        setState({ busy: 'restore', error: '' })
        try {
          const plan = await callTool('previewRestore', { backupId: ids[0], targetPath: s.targetPath || undefined })
          setState({ busy: '', restorePlans: [plan] })
        } catch (error) {
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      async function runRestore () {
        const ids = selectedBackupIds(s)
        if (!ids.length) return
        setState({ busy: 'restore', error: '' })
        try {
          let result
          if (ids.length === 1) {
            result = await callTool('restore', {
              backupId: ids[0],
              targetPath: s.targetPath || undefined,
              merge: s.merge,
              confirm: true
            })
            result = {
              ok: result.ok,
              total: 1,
              restored: result.ok ? 1 : 0,
              failed: result.ok ? 0 : 1,
              skipped: 0,
              results: [result]
            }
          } else {
            try {
              result = await callTool('restoreMany', { backupIds: ids, confirm: true })
            } catch (error) {
              if (!isUnknownTool(error)) throw error
              // 旧 Host 没有批量恢复：逐个来，拼成同样的结构
              const results = []
              for (const id of ids) {
                try {
                  results.push(await callTool('restore', { backupId: id, confirm: true }))
                } catch (inner) {
                  results.push({ ok: false, backupId: id, title: id, error: String(inner && inner.message ? inner.message : inner) })
                }
              }
              result = {
                ok: results.every((r) => r.ok),
                total: results.length,
                restored: results.filter((r) => r.ok).length,
                failed: results.filter((r) => !r.ok).length,
                skipped: 0,
                results
              }
            }
          }
          setState({ busy: '', step: 'done', restoreResult: result })
          void loadBackups()
          void loadList()
        } catch (error) {
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      async function goConfirm () {
        const ids = selectedIds(s)
        if (!ids.length) { setState({ error: '请先勾选要删除的工作' }); return }
        setState({ busy: 'preview', step: 'confirm', plans: [], typed: '', error: '', result: null })
        try {
          let plans
          try {
            const data = await callTool('previewMany', { workspaceIds: ids })
            plans = data.plans || []
          } catch (error) {
            // 旧 Host 没有 previewMany：退回逐个清点（慢一点，但功能照常）
            if (!isUnknownTool(error)) throw error
            plans = []
            for (const id of ids) plans.push(await callTool('preview', { workspaceId: id }))
          }
          setState({ busy: '', plans })
        } catch (error) {
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      async function runRemove () {
        const ids = selectedIds(s)
        if (!ids.length) return
        // 被拦下的不动：Host 会跳过，旧 Host 的逐删接口没有这个概念，所以在客户端先分好。
        const allowed = new Set((s.plans || [])
          .filter((p) => p.canDelete && p.blockers.length === 0)
          .map((p) => p.workspace.id))
        const targets = ids.filter((id) => allowed.has(id))
        if (!targets.length) { setState({ error: '选中的工作都不能删（见上方原因）' }); return }
        setState({ busy: 'remove', error: '' })
        try {
          let result
          try {
            result = await callTool('removeMany', { workspaceIds: targets, confirm: true })
          } catch (error) {
            if (!isUnknownTool(error)) throw error
            // 旧 Host：逐个删，拼成与 removeMany 相同的结构
            const results = []
            for (const id of targets) {
              try {
                results.push(await callTool('remove', { workspaceId: id, confirm: true }))
              } catch (inner) {
                const plan = (s.plans || []).find((p) => p.workspace.id === id)
                results.push({
                  ok: false,
                  workspaceId: id,
                  title: plan ? plan.workspace.title : id,
                  error: String(inner && inner.message ? inner.message : inner)
                })
              }
            }
            const skipped = ids.length - targets.length
            result = {
              ok: results.every((r) => r.ok) && skipped === 0,
              total: ids.length,
              deleted: results.filter((r) => r.ok).length,
              failed: results.filter((r) => !r.ok).length,
              skipped,
              results
            }
          }
          setState({ busy: '', step: 'done', result })
          void loadList()
        } catch (error) {
          setState({ busy: '', error: String(error && error.message ? error.message : error) })
        }
      }

      React.useEffect(() => {
        if (!s.open || s.busy) return
        if (s.mode === 'restore') {
          if (s.backups === null) void loadBackups()
          return
        }
        if (s.list === null) void loadList()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [s.open, s.mode, s.list, s.backups, s.busy])

      // 所有 hook 已在上面无条件调用完，这里才允许提前返回。
      if (!s.open) return null

      const workspaces = (s.list && s.list.workspaces) || []
      const plans = s.plans || []
      const chosen = selectedIds(s)
      const one = chosen.length === 1
      // 单个工作要求手打标题；多个工作要求手打「删除」。都是刻意保留的摩擦。
      const needTyped = one ? ((workspaces.find((w) => w.id === chosen[0]) || {}).title || '') : '删除'
      const typedOk = plans.length ? s.typed.trim() === needTyped.trim() : false

      // 恢复模式用到的派生值
      const chosenBackups = selectedBackupIds(s)
      const needRestoreTyped = restoreNeedTyped(s.restorePlans || [])

      // ---- 恢复：选备份 ------------------------------------------------
      function restorePickBody () {
        const backups = s.backups || []
        if (s.busy === 'backups') {
          return h('div', { className: 'dswd-empty' }, h('span', { className: 'dswd-spin' }), '正在读取备份列表…')
        }
        if (!backups.length) {
          return h('div', null,
            h('div', { className: 'dswd-empty' }, '还没有任何备份。用「删除」删掉工作时会自动生成备份。'),
            h('div', { className: 'dswd-note dswd-note-info' },
              '备份位置：' + ((s.list && s.list.backupDir) || '~/.dsh/storages/work-deleter')))
        }
        const usable = backups.filter((b) => !b.problem)
        const allOn = usable.length > 0 && usable.every((b) => s.selectedBackups[b.id])
        return h('div', null,
          h('div', { className: 'dswd-list' },
            backups.map((b) => h('label', {
              key: b.id,
              className: 'dswd-opt',
              'data-on': s.selectedBackups[b.id] ? '1' : '0',
              style: b.problem ? { opacity: 0.55 } : undefined
            },
            h('input', {
              type: 'checkbox',
              checked: Boolean(s.selectedBackups[b.id]),
              disabled: Boolean(b.problem),
              onChange: () => toggleBackup(b.id),
              'aria-label': '选择备份 ' + b.id,
              style: { marginTop: 3, flex: '0 0 auto' }
            }),
            h('div', { className: 'dswd-opt-main' },
              h('div', { className: 'dswd-opt-name' }, b.title || '(无标题)'),
              h('div', { className: 'dswd-opt-path', title: b.workDir }, b.workDir || '(备份没记录原路径)'),
              h('div', { className: 'dswd-meta' },
                h('span', null, formatWhen(b.createdAt || b.id)),
                h('span', null, `${b.workFiles} 个文件`),
                h('span', null, `${b.sessions} 个会话`),
                b.hasRecord ? null : h('span', { className: 'dswd-tag dswd-tag-warn' }, '缺登记记录'),
                b.problem ? h('span', { className: 'dswd-tag dswd-tag-err' }, '损坏')
                  : b.hasWorkdir ? null : h('span', { className: 'dswd-tag dswd-tag-warn' }, '无工作文件')
              )
            )))
          ),
          h('div', { className: 'dswd-sec', style: { marginTop: 10, marginBottom: 0 } },
            h('div', { className: 'dswd-meta' },
              h('button', {
                type: 'button', className: 'dswd-btn',
                style: { padding: '2px 10px', fontSize: 11.5 },
                disabled: busy || usable.length === 0,
                onClick: () => selectAllBackups(!allOn)
              }, allOn ? '全不选' : '全选'),
              h('span', { style: { alignSelf: 'center' } },
                chosenBackups.length ? `已选 ${chosenBackups.length} / ${usable.length}` : `共 ${backups.length} 个备份`),
              h('button', {
                type: 'button', className: 'dswd-btn',
                style: { padding: '2px 8px', fontSize: 11 },
                onClick: loadBackups, disabled: busy
              }, '刷新')))
        )
      }

      // ---- 恢复：核对 --------------------------------------------------
      function restoreConfirmBody () {
        const rplans = s.restorePlans || []
        if (!rplans.length) {
          return s.error
            ? null
            : h('div', { className: 'dswd-empty' }, h('span', { className: 'dswd-spin' }), '正在读取备份内容…')
        }
        const single = rplans.length === 1 ? rplans[0] : null
        const okPlans = rplans.filter((p) => p.canRestore && !p.error)
        const blockedPlans = rplans.filter((p) => !p.canRestore || p.error)
        const totalFiles = rplans.reduce((sum, p) => sum + (p.willWriteFiles || 0), 0)
        const totalSessions = rplans.reduce((sum, p) => sum + ((p.sessions || []).length), 0)
        const anyOccupied = rplans.some((p) => p.targetExists && p.existingFiles > 0)

        return h('div', null,
          h('div', { className: 'dswd-sec' },
            h('dl', { className: 'dswd-kv' },
              h('dt', null, '选中'),
              h('dd', null, `${rplans.length} 个备份（可恢复 ${okPlans.length}${blockedPlans.length ? `，被拦 ${blockedPlans.length}` : ''}）`),
              h('dt', null, single ? '原路径' : '恢复方式'),
              h('dd', { className: single ? 'dswd-mono' : undefined },
                single ? (single.originalPath || '(无)') : '各自回到原路径'),
              h('dt', null, '恢复内容'),
              h('dd', null, `${totalFiles} 个文件、${totalSessions} 个会话`)))
          ,
          single
            ? h('div', { className: 'dswd-sec' },
              h('p', { className: 'dswd-lb' }, '恢复到'),
              h('input', {
                className: 'dswd-in',
                value: s.targetPath,
                placeholder: single.originalPath || '绝对路径',
                disabled: busy,
                onChange: (e) => setState({ targetPath: e.target.value })
              }),
              h('div', { className: 'dswd-actions' },
                h('button', {
                  type: 'button', className: 'dswd-btn', disabled: busy,
                  onClick: () => setState({ targetPath: single.originalPath || '' })
                }, '用原路径'),
                h('button', {
                  type: 'button', className: 'dswd-btn', disabled: busy || !s.targetPath,
                  onClick: refreshSingleRestorePlan
                }, '按此路径重新核对')),
              single.targetChanged
                ? h('div', { className: 'dswd-note dswd-note-info' }, '注意：恢复位置和原路径不同，会话目录也会按新路径重新归档。')
                : null)
            : h('div', { className: 'dswd-sec' },
              h('div', { className: 'dswd-note dswd-note-info' },
                '批量恢复一律回到各自的原路径。想把某一个换地方，单独恢复它即可。')),
          rplans.length > 1
            ? h('div', { className: 'dswd-sec' },
              h('p', { className: 'dswd-lb' }, '即将恢复'),
              h('div', { className: 'dswd-mono', style: { fontSize: 12 } },
                rplans.map((p) => h('div', { key: p.backupId, style: { marginBottom: 4 } },
                  h('div', { style: p.canRestore && !p.error ? undefined : { opacity: 0.6 } },
                    `${p.canRestore && !p.error ? '✓' : '✕'} ${((p.record && p.record.title) || p.originalPath || p.backupId)}`),
                  h('div', { style: { paddingLeft: 14, opacity: 0.8 } },
                    `${p.willWriteFiles || 0} 个文件、${(p.sessions || []).length} 个会话` +
                    (p.targetExists ? '（目标已存在，只补缺失）' : ''))
                ))))
            : null,
          blockedPlans.length
            ? h('div', { className: 'dswd-sec' },
              h('p', { className: 'dswd-lb' }, `这 ${blockedPlans.length} 个会跳过`),
              blockedPlans.map((p) => h(Warning, { key: p.backupId },
                `⛔ ${p.backupId}\n${[...(p.blockers || []), p.error].filter(Boolean).join('；')}`)))
            : null,
          single && single.targetExists && single.existingFiles > 0
            ? h('div', { className: 'dswd-sec' },
              h(Warning, null, `目标目录已存在，里面有 ${single.existingFiles} 个文件。默认只补缺失的文件，不覆盖已有文件。`))
            : anyOccupied && !single
              ? h('div', { className: 'dswd-sec' },
                h('div', { className: 'dswd-note dswd-note-info' },
                  '有备份的目标目录已存在：批量模式只补缺失文件，不覆盖已有文件。'))
              : null,
          h('div', { className: 'dswd-sec' },
            h('label', { className: 'dswd-meta', style: { cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: s.merge,
                disabled: busy,
                onChange: (e) => setState({ merge: e.target.checked })
              }),
              ' 允许覆盖同名文件（用备份里的版本覆盖现在的）')),
          (single && (single.warnings || []).filter((w) => !(single.targetExists && /目标目录已存在/.test(w))).length)
            ? h('div', { className: 'dswd-sec' },
              (single.warnings || [])
                .filter((w) => !(single.targetExists && /目标目录已存在/.test(w)))
                .map((w) => h('div', { key: w, className: 'dswd-note dswd-note-info' }, 'ℹ ' + w)))
            : null,
          h('div', { className: 'dswd-sec', style: { marginBottom: 0 } },
            h('p', { className: 'dswd-lb' }, `确认恢复：输入「${needRestoreTyped}`),
            h('input', {
              className: 'dswd-in',
              value: s.typed,
              placeholder: needRestoreTyped,
              disabled: busy,
              onChange: (e) => setState({ typed: e.target.value })
            }),
            h('div', { className: 'dswd-note dswd-note-info', style: { marginTop: 8 } },
              '恢复只写文件、不删除任何东西；登记会补回 workspace.json。'))
        )
      }

      // ---- 恢复：结果 --------------------------------------------------
      function restoreDoneBody () {
        const r = s.restoreResult || {}
        const results = r.results || []
        return h('div', null,
          h('p', { className: r.ok ? 'dswd-ok' : 'dswd-err' },
            `共 ${r.total || results.length} 个：成功 ${r.restored || 0}，失败 ${r.failed || 0}，跳过 ${r.skipped || 0}。`),
          results.length
            ? h('div', { className: 'dswd-sec' },
              h('div', { className: 'dswd-mono', style: { fontSize: 12 } },
                results.map((item) => h('div', { key: item.backupId || item.target, style: { marginBottom: 4 } },
                  h('div', null, `${item.ok ? '✓' : '✕'} ${item.title || item.backupId || ''}`),
                  item.ok
                    ? h('div', { style: { paddingLeft: 14, opacity: 0.8 } },
                      `写入 ${item.filesWritten || 0} 个文件${item.filesSkipped ? `（跳过 ${item.filesSkipped}）` : ''}，` +
                      `会话 ${item.sessionsRestored || 0} 个，登记${item.registrationChanged ? '已补回' : '本来就在'}`,
                      item.target ? h('div', { style: { opacity: 0.7 } }, item.target) : null)
                    : h('div', { style: { paddingLeft: 14 } }, item.error || '失败'),
                  item.ok && item.failures && item.failures.length
                    ? h('div', { style: { paddingLeft: 14 } }, `⚠ ${item.failures.map((f) => `${f.what} ${shortPath(f.target, 44)}`).join('；')}`)
                    : null
                ))))
            : null,
          h('div', { className: 'dswd-note dswd-note-info' },
            '重启 DSH 后，恢复的工作才会出现在侧边栏。'))
      }

      let body
      if (s.mode === 'restore') {
        body = s.step === 'pick' ? restorePickBody() : s.step === 'confirm' ? restoreConfirmBody() : restoreDoneBody()
      } else if (s.step === 'pick') {
        const rows = visibleRows(s)
        const allOn = rows.length > 0 && rows.every((w) => s.selected[w.id])
        const someOn = rows.some((w) => s.selected[w.id])
        body = h('div', null,
          s.busy === 'list'
            ? h('div', { className: 'dswd-empty' }, h('span', { className: 'dswd-spin' }), '正在读取本机工作并统计体积…')
            : rows.length === 0
              ? h('div', { className: 'dswd-empty' }, '没有可删除的工作。')
              : h('div', { className: 'dswd-list' },
                rows.map((w) => h('label', {
                  key: w.id,
                  className: 'dswd-opt',
                  'data-on': s.selected[w.id] ? '1' : '0',
                  style: w.isSelf ? { opacity: 0.6 } : undefined
                },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(s.selected[w.id]),
                  disabled: Boolean(w.isSelf),
                  onChange: () => toggle(w.id),
                  'aria-label': '选择 ' + (w.title || '(无标题)'),
                  style: { marginTop: 3, flex: '0 0 auto' }
                }),
                h('div', { className: 'dswd-opt-main' },
                  h('div', { className: 'dswd-opt-name' }, w.title || '(无标题)'),
                  h('div', { className: 'dswd-opt-path', title: w.path }, w.path || '(未登记目录)'),
                  h('div', { className: 'dswd-meta' },
                    h('span', null, `${w.sessionCount} 个会话`),
                    h('span', null, formatBytes(w.bytes)),
                    w.isSelf ? h('span', { className: 'dswd-tag dswd-tag-err' }, '插件自身，不可删') : null,
                    w.dirExists ? null : h('span', { className: 'dswd-tag dswd-tag-warn' }, '目录已不存在'),
                    w.liveSessions ? h('span', { className: 'dswd-tag dswd-tag-warn' }, '有会话打开中') : null,
                    w.activeSchedules ? h('span', { className: 'dswd-tag dswd-tag-err' }, `${w.activeSchedules} 个活动定时任务`) : null
                  ))
                ))),
          h('div', { className: 'dswd-sec', style: { marginTop: 10, marginBottom: 0 } },
            h('div', { className: 'dswd-meta' },
              h('button', {
                type: 'button', className: 'dswd-btn',
                style: { padding: '2px 10px', fontSize: 11.5 },
                disabled: busy || rows.length === 0,
                onClick: () => selectAll(!allOn)
              }, allOn ? '全不选' : '全选'),
              h('span', { style: { alignSelf: 'center' } },
                someOn ? `已选 ${chosen.length} / ${rows.length}` : `共 ${rows.length} 个`),
              h('button', {
                type: 'button', className: 'dswd-btn',
                style: { padding: '2px 8px', fontSize: 11 },
                onClick: loadList, disabled: busy
              }, '刷新'),
              h('label', { style: { cursor: 'pointer', alignSelf: 'center' } },
                h('input', {
                  type: 'checkbox',
                  checked: s.showAll,
                  onChange: (e) => setState({ showAll: e.target.checked })
                }),
                ' 显示空壳登记')))
        )
      } else if (s.step === 'confirm') {
        const previewing = !plans.length && !s.error
        const canDo = plans.filter((p) => p.canDelete && p.blockers.length === 0)
        const blockedPlans = plans.filter((p) => !p.canDelete || p.blockers.length > 0)
        const totalBytes = plans.reduce((sum, p) => sum + (p.totals ? p.totals.bytes : 0), 0)
        const totalFiles = plans.reduce((sum, p) => sum + (p.totals ? p.totals.files : 0), 0)
        const totalSessions = plans.reduce((sum, p) => sum + (p.workspace ? p.workspace.sessionCount : 0), 0)
        body = h('div', null,
          previewing
            ? h('div', { className: 'dswd-empty' }, h('span', { className: 'dswd-spin' }), `正在清点 ${chosen.length} 个工作会删掉什么…`)
            : null,
          plans.length
            ? h('div', { className: 'dswd-sec' },
              h('dl', { className: 'dswd-kv' },
                h('dt', null, '选中'),
                h('dd', null, `${chosen.length} 个工作（可删除 ${canDo.length}${blockedPlans.length ? `，被拦 ${blockedPlans.length}` : ''}）`),
                h('dt', null, '会话'),
                h('dd', null, `${totalSessions} 个`),
                h('dt', null, '合计'),
                h('dd', null, `${formatBytes(totalBytes)}，${totalFiles} 个文件`)))
            : null,
          plans.length
            ? h('div', { className: 'dswd-sec' },
              h('p', { className: 'dswd-lb' }, '即将永久删除'),
              h('div', { className: 'dswd-mono', style: { fontSize: 12 } },
                plans.map((p) => h('div', { key: p.workspace.id, style: { marginBottom: 6 } },
                  h('div', { style: p.canDelete && !p.blockers.length ? undefined : { opacity: 0.6 } },
                    `${p.canDelete && !p.blockers.length ? '✓' : '✕'} ${p.workspace.title}`),
                  p.delete.dirWillDelete ? h('div', { style: { paddingLeft: 14 } }, '📁 ' + shortPath(p.delete.dir, 78)) : null,
                  h('div', { style: { paddingLeft: 14 } },
                    `💬 ${p.delete.sessionDirs.length} 个会话目录`),
                  h('div', { style: { paddingLeft: 14, opacity: 0.75 } },
                    '🗂 登记 ' + p.delete.registryEntry)
                ))))
            : null,
          blockedPlans.length
            ? h('div', { className: 'dswd-sec' },
              h('p', { className: 'dswd-lb' }, `这 ${blockedPlans.length} 个会被跳过`),
              blockedPlans.map((p) => h(Warning, { key: p.workspace.id },
                `⛔ ${p.workspace.title}\n${[...p.blockers, p.reason].filter(Boolean).join('；')}`)))
            : null,
          plans.length && plans.some((p) => p.safety.length)
            ? h('div', { className: 'dswd-sec' },
              [...new Set(plans.flatMap((p) => p.safety))].map((x) =>
                h('div', { key: x, className: 'dswd-note dswd-note-info' }, 'ℹ ' + x)))
            : null,
          plans.length && canDo.length
            ? h('div', { className: 'dswd-sec', style: { marginBottom: 0 } },
              h('p', { className: 'dswd-lb' },
                one ? `确认删除：输入工作标题「${needTyped}」` : `确认删除 ${canDo.length} 个工作：输入「${needTyped}」`),
              h('input', {
                className: 'dswd-in',
                value: s.typed,
                placeholder: needTyped,
                autoFocus: true,
                disabled: busy,
                onChange: (e) => setState({ typed: e.target.value })
              }),
              h('div', { className: 'dswd-note dswd-note-info', style: { marginTop: 8 } },
                `每个工作删除前都会单独备份到 ${(plans[0] && plans[0].backupDir) || ''}，可手动还原。`))
            : null
        )
      } else {
        const r = s.result || {}
        const results = r.results || []
        body = h('div', null,
          h('p', { className: r.ok ? 'dswd-ok' : 'dswd-err' },
            `共 ${r.total || results.length} 个：成功 ${r.deleted || 0}，失败 ${r.failed || 0}，跳过 ${r.skipped || 0}。`),
          results.length
            ? h('div', { className: 'dswd-sec' },
              h('div', { className: 'dswd-mono', style: { fontSize: 12 } },
                results.map((item) => h('div', { key: item.workspaceId, style: { marginBottom: 4 } },
                  h('div', null, `${item.ok ? '✓' : '✕'} ${item.title}`),
                  item.ok
                    ? h('div', { style: { paddingLeft: 14, opacity: 0.8 } },
                      `目录${item.dirRemoved ? '已删' : '保留'}，会话 ${item.sessionsRemoved}/${item.sessionsTotal}，登记${item.registryChanged ? '已清' : '无'}`)
                    : h('div', { style: { paddingLeft: 14 } }, item.error || '失败'),
                  item.ok && item.failures && item.failures.length
                    ? h('div', { style: { paddingLeft: 14 } }, `⚠ ${item.failures.map((f) => `${f.what} ${shortPath(f.target, 48)}`).join('；')}`)
                    : null
                ))))
            : null,
          h('div', { className: 'dswd-note dswd-note-info' },
            '备份位置：',
            h('span', { className: 'dswd-mono' }, (results[0] && results[0].backupDir) || s.list && s.list.backupDir || ''),
            h('button', {
              type: 'button', className: 'dswd-copy',
              onClick: () => {
                const dir = (results[0] && results[0].backupDir) || (s.list && s.list.backupDir) || ''
                try { void navigator.clipboard?.writeText(String(dir)) } catch { /* 复制失败不影响删除结果 */ }
              }
            }, '复制'),
            '\n若这些工作刚才在界面上还是打开的，请重启 DSH 让它们从列表里消失。'))
      }

      const foot = []
      if (s.mode === 'restore') {
        const rplans = s.restorePlans || []
        const okPlans = rplans.filter((p) => p.canRestore && !p.error)
        const okTyped = rplans.length ? s.typed.trim() === needRestoreTyped.trim() : false
        if (s.step === 'pick') {
          foot.push(h('span', { key: 'h', className: 'dswd-hint' },
            chosenBackups.length ? `已选 ${chosenBackups.length} 个备份` : '勾选要恢复的备份，可多选'))
          foot.push(h('button', { key: 'c', type: 'button', className: 'dswd-btn', onClick: onClose }, '关闭'))
          foot.push(h('button', {
            key: 'n', type: 'button', className: 'dswd-btn dswd-danger',
            disabled: busy || chosenBackups.length === 0,
            onClick: goRestoreConfirm
          }, busy === 'restore' ? '读取中…' : '下一步'))
        } else if (s.step === 'confirm') {
          foot.push(h('span', { key: 'h', className: 'dswd-hint' }, '第 2 步 / 共 3 步'))
          foot.push(h('button', {
            key: 'b', type: 'button', className: 'dswd-btn', disabled: busy,
            onClick: () => setState({ step: 'pick', restorePlans: [], typed: '', merge: false, error: '' })
          }, '返回'))
          foot.push(h('span', {
            key: 'why',
            style: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary,#6b7280)' },
            'aria-live': 'polite'
          }, !rplans.length
            ? ''
            : okPlans.length === 0
              ? '选中的备份都不能恢复（见上方原因）'
              : !okTyped ? `先输入「${needRestoreTyped}」` : ''))
          foot.push(h('button', {
            key: 'r', type: 'button', className: 'dswd-btn dswd-danger',
            disabled: busy || okPlans.length === 0 || !okTyped,
            onClick: runRestore
          }, busy === 'restore'
            ? '恢复中…'
            : (okPlans.length > 1 ? `恢复 ${okPlans.length} 个` : '开始恢复')))
        } else {
          foot.push(h('span', { key: 'h', className: 'dswd-hint' }, '第 3 步 / 共 3 步'))
          foot.push(h('button', {
            key: 'a', type: 'button', className: 'dswd-btn',
            onClick: () => setState({ step: 'pick', restorePlans: [], restoreResult: null, typed: '', merge: false, selectedBackups: {}, error: '' })
          }, '再恢复一批'))
          foot.push(h('button', { key: 'x', type: 'button', className: 'dswd-btn dswd-danger', onClick: onClose }, '完成'))
        }
      } else if (s.step === 'pick') {
        foot.push(h('span', { key: 'h', className: 'dswd-hint' },
          chosen.length ? `已选 ${chosen.length} 个工作` : '勾选要删除的工作，可多选'))
        foot.push(h('button', { key: 'c', type: 'button', className: 'dswd-btn', onClick: onClose }, '关闭'))
        foot.push(h('button', {
          key: 'n', type: 'button', className: 'dswd-btn dswd-danger',
          disabled: busy || chosen.length === 0,
          onClick: goConfirm
        }, busy === 'preview' ? '清点中…' : '下一步'))
      } else if (s.step === 'confirm') {
        const canDo = plans.filter((p) => p.canDelete && p.blockers.length === 0)
        foot.push(h('span', { key: 'h', className: 'dswd-hint' }, '第 2 步 / 共 3 步'))
        foot.push(h('button', {
          key: 'b', type: 'button', className: 'dswd-btn', disabled: busy,
          onClick: () => setState({ step: 'pick', plans: [], typed: '', error: '' })
        }, '返回'))
        foot.push(h('span', {
          key: 'why',
          style: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary,#6b7280)' },
          'aria-live': 'polite'
        }, !plans.length
          ? ''
          : canDo.length === 0
            ? '选中的工作都不能删（见上方原因）'
            : !typedOk ? `先输入「${needTyped}」` : ''))
        foot.push(h('button', {
          key: 'd',
          type: 'button',
          className: 'dswd-btn dswd-danger',
          disabled: busy || canDo.length === 0 || !typedOk,
          onClick: runRemove
        }, busy === 'remove' ? '删除中…' : (canDo.length > 1 ? `永久删除 ${canDo.length} 个` : '永久删除')))
      } else {
        foot.push(h('span', { key: 'h', className: 'dswd-hint' }, '第 3 步 / 共 3 步'))
        foot.push(h('button', {
          key: 'a', type: 'button', className: 'dswd-btn',
          onClick: () => setState({ step: 'pick', result: null, plans: [], typed: '', error: '', selected: {} })
        }, '再删一批'))
        foot.push(h('button', { key: 'x', type: 'button', className: 'dswd-btn dswd-danger', onClick: onClose }, '完成'))
      }

      const title = s.mode === 'restore'
        ? (s.step === 'pick' ? '恢复工作' : s.step === 'confirm' ? '确认恢复' : '恢复结果')
        : (s.step === 'pick' ? '删除工作' : s.step === 'confirm' ? '确认删除' : '删除结果')

      return h('div', {
        className: 'dswd-mask',
        onMouseDown: (e) => { if (e.target === e.currentTarget && !busy) onClose() }
      },
      h('div', { className: 'dswd-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { className: 'dswd-head' },
          h('h2', { className: 'dswd-title' }, title),
          h('button', { type: 'button', className: 'dswd-x', onClick: onClose, 'aria-label': '关闭' }, '\u00d7')
        ),
        h('div', { className: 'dswd-body' },
          h('div', { className: 'dswd-seg', role: 'tablist' },
            h('button', {
              type: 'button', role: 'tab', className: 'dswd-seg-btn',
              'aria-selected': s.mode === 'delete' ? 'true' : 'false',
              'data-on': s.mode === 'delete' ? '1' : '0',
              disabled: busy,
              onClick: () => { if (s.mode !== 'delete') switchMode('delete') }
            }, '删除'),
            h('button', {
              type: 'button', role: 'tab', className: 'dswd-seg-btn',
              'aria-selected': s.mode === 'restore' ? 'true' : 'false',
              'data-on': s.mode === 'restore' ? '1' : '0',
              disabled: busy,
              onClick: () => { if (s.mode !== 'restore') switchMode('restore') }
            }, '恢复')),
          h('div', { className: 'dswd-steps' },
            h('span', { 'data-on': s.step === 'pick' ? '1' : '0' }, s.mode === 'restore' ? '① 选备份' : '① 选工作'),
            h('span', null, '›'),
            h('span', { 'data-on': s.step === 'confirm' ? '1' : '0' }, '② 核对'),
            h('span', null, '›'),
            h('span', { 'data-on': s.step === 'done' ? '1' : '0' }, '③ 完成')),
          s.error ? h('div', { className: 'dswd-err' }, s.error) : null,
          body
        ),
        h('div', { className: 'dswd-foot' }, foot)
      ))
    }

    return {
      inject: ['slots', 'remote', 'remote.commands', 'sessions'],
      apply (ctx) {
        const callTool = (tool, payload) => call(ctx, tool, payload)

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dswd.entry',
          order: 30,
          inject: () => ({
            onClick: () => setState({
              open: true, step: 'pick', busy: '', error: '',
              selected: {}, plans: [], typed: '', result: null
            })
          })
        }, DeleteButton))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dswd.dialog',
          inject: () => ({ onClose: reset, callTool })
        }, Panel))
      }
    }
  }
})
