/**
 * 工作删除插件 —— Host 侧
 *
 * 一个工作（workspace）在 DSH 里由三部分组成：
 *   1. 工作目录               —— 用户选的那个文件夹（可能就在 D:\Harness Record\... 下面）
 *   2. 会话目录               —— ~/.dsh/sessions/<项目键>/<会话 id>/ （每个会话一个文件夹）
 *   3. workspace.json 登记    —— ~/.dsh/storages/workspace.json 的 tables.workspaces[id]
 *
 * 「删除」= 把这三块一起删掉。三块之外的任何东西都不碰。
 *
 * 与 Client 的通道：Host 开一个只监听本机回环地址的 HTTP 路由
 *   POST /plugin-http/dsh-work-deleter  { tool, payload }  ->  { ok, data } | { ok:false, error }
 * Client 用同源 fetch 调用（Desktop 的窗口本身就是从本机 Host 加载的，Pages 与 file: 情形下自动退回命令桥）。
 *
 * 安全护栏（删除是不可撤销的操作，宁可拒绝也不误删）：
 *   · 路径必须绝对、规范化后仍等于自身、不是盘符根、不是 DSH 家目录或它的上级、
 *     不是会话/存储目录本身；必须位于用户目录、DSH 导入根或任一本机工作区内。
 *   · 有活动的定时任务引用被删工作时拒绝。
 *   · 先整体备份（工作目录 + 会话目录 + workspace.json），再从登记表里摘掉它，
 *     最后删磁盘内容；删完再做一次兜底清理，保证登记表里绝不会残留坏路径。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'work-deleter'

const PREFIX = 'dsh-work-deleter'
const ROUTE = '/plugin-http/dsh-work-deleter'
const HERE = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function log (level, message) {
  try {
    const logger = globalThis.__dshWorkDeleterLogger
    if (logger && typeof logger[level] === 'function') logger[level](message)
  } catch { /* 日志失败不影响主流程 */ }
}

function dshHome () {
  if (process.env.DSH_HOME) return path.resolve(process.env.DSH_HOME)
  const base = process.env.USERPROFILE || process.env.HOME || os.homedir()
  return path.join(base, '.dsh')
}

function workspacesFile (home) { return path.join(home, 'storages', 'workspace.json') }
function backupRoot (home) { return path.join(home, 'storages', 'work-deleter') }
function sessionsRoot (home) { return path.join(home, 'sessions') }
function projCacheRoot (home) { return path.join(home, 'storages', 'session_projcache', 'sessions') }
function scheduleFile (home) { return path.join(home, 'storages', 'schedule.json') }

function readJson (file, fallback = null) {
  try {
    // 容忍 BOM：有些编辑器/旧工具写出的 JSON 带 U+FEFF，JSON.parse 会直接失败。
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(text)
  } catch { return fallback }
}

function writeJsonAtomic (file, value) {
  const tmp = `${file}.tmp-${process.pid}`
  fsWriteFile(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(safeLong(tmp), safeLong(file))
}

function exists (p) {
  try { return fs.existsSync(safeLong(p)) } catch { return false }
}

function isDir (p) {
  try { return fs.statSync(safeLong(p)).isDirectory() } catch { return false }
}

function isFile (p) {
  try { return fs.statSync(safeLong(p)).isFile() } catch { return false }
}

function realpathSafe (p) {
  try { return fs.realpathSync.native(p) } catch {
    try { return fs.realpathSync(p) } catch { return null }
  }
}

function norm (p) {
  if (!p) return ''
  let out = String(p).replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
  if (/^[A-Za-z]:$/.test(out)) out += '\\'
  return process.platform === 'win32' ? out.toLowerCase() : out
}

function samePath (a, b) { return norm(a) !== '' && norm(a) === norm(b) }

function inside (child, parent) {
  const c = norm(child)
  const p = norm(parent)
  if (!c || !p) return false
  if (c === p) return true
  return c.startsWith(p.endsWith('\\') ? p : p + '\\')
}

function isRootDir (p) {
  const q = String(p).replace(/[\\/]+$/, '')
  return q === '' || /^[A-Za-z]:$/.test(q) || q === '/'
}

/**
 * Windows 上本机可能没开 LongPathsEnabled，而 ~/.dsh 本身就在很深的路径下时，
 * 会话文件夹路径很容易超过 260 字符。所有读写/删除都走长路径前缀的安全封装。
 */
const LONG_PREFIX = process.platform === 'win32' ? '\\\\?\\' : ''

function longPath (p) {
  if (!LONG_PREFIX) return p
  const abs = path.resolve(p)
  if (abs.startsWith('\\\\?\\')) return abs
  if (abs.startsWith('\\\\')) return '\\\\?\\UNC\\' + abs.slice(2)
  return LONG_PREFIX + abs
}

function fsLstat (p) { return fs.lstatSync(safeLong(p)) }
function fsIsDir (p) {
  try { return fs.statSync(safeLong(p)).isDirectory() } catch { return false }
}
function fsReadDir (p) { return fs.readdirSync(safeLong(p), { withFileTypes: true }) }
function fsReaddirNames (p) { return fs.readdirSync(safeLong(p)) }
function fsRm (p, options) { return fs.rmSync(safeLong(p), options) }
function fsMkdir (p) { return fs.mkdirSync(safeLong(p), { recursive: true }) }
function fsCopyFile (from, to) { return fs.copyFileSync(safeLong(from), safeLong(to)) }
function fsWriteFile (file, data) { return fs.writeFileSync(safeLong(file), data) }
function fsReadFileUtf8 (file) { return fs.readFileSync(safeLong(file), 'utf8') }

/**
 * Electron 的 ASAR 层会把任何含 ".asar" 的路径当成归档内路径处理，而带 \\?\ 前缀的路径
 * 对 ASAR 层不透明（工作目录恰好放在 …\resources\app.asar\… 下时会直接读失败）。
 * 所以这类路径不加前缀，其余照常加，以便超过 260 字符时仍可读写/删除。
 */
function safeLong (p) {
  if (!LONG_PREFIX) return p
  const abs = path.resolve(p)
  if (/\.asar([\\/]|$)/i.test(abs)) return abs
  return longPath(abs)
}

function dirSize (dir) {
  let total = 0
  let files = 0
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let items
    try { items = fsReadDir(cur) } catch { continue }
    for (const it of items) {
      const abs = path.join(cur, it.name)
      if (it.isDirectory()) stack.push(abs)
      else if (it.isFile()) {
        files++
        try { total += fs.statSync(safeLong(abs)).size } catch { /* 统计失败忽略 */ }
      }
    }
  }
  return { bytes: total, files }
}

function countEntries (dir) {
  try { return fsReaddirNames(dir).length } catch { return 0 }
}

/** 照抄 DSH 的目录名编码规则（dsh-session-persistence-jsonl 的 projectKey），用来定位会话目录。 */
function projectKeyOf (cwd) {
  if (!cwd) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i]
    if (ch === '\\' || ch === '/' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function unique (list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!item) continue
    const key = norm(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

// ---------------------------------------------------------------------------
// 读取本机状态
// ---------------------------------------------------------------------------

function readRegistry (home) {
  const file = workspacesFile(home)
  const doc = readJson(file, null)
  if (!doc || typeof doc !== 'object') throw new Error(`读不到 ${file}`)
  if (!doc.tables || typeof doc.tables !== 'object') doc.tables = {}
  if (!doc.tables.workspaces || typeof doc.tables.workspaces !== 'object') doc.tables.workspaces = {}
  if (!doc.global || typeof doc.global !== 'object') doc.global = {}
  return doc
}

function readSchedules (home) {
  const doc = readJson(scheduleFile(home), null)
  const table = doc && doc.tables && doc.tables.tasks
  if (!table || typeof table !== 'object') return []
  return Object.values(table).map((task) => {
    const record = (task && task.record) || {}
    const involved = Array.isArray(task && task.involvedSessionIds) ? task.involvedSessionIds : []
    const targetSession = task && task.target && task.target.sessionId ? [task.target.sessionId] : []
    const lastSession = task && task.lastDelivery && task.lastDelivery.targetSessionId
      ? [task.lastDelivery.targetSessionId]
      : []
    return {
      id: String(record.id || ''),
      title: String(record.title || record.id || ''),
      status: String(task.status || ''),
      sessionIds: unique([...involved, ...targetSession, ...lastSession])
    }
  })
}

/** sessionId -> { dir, projectDir, projectKey }，扫一遍 sessions 根目录。 */
function scanSessionDirs (home) {
  const root = sessionsRoot(home)
  const map = new Map()
  let entries
  try { entries = fsReadDir(root) } catch { return map }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // 项目目录与「会话目录」同名（--...--），一律当容器跳过；只看里面。
    const projectDir = path.join(root, entry.name)
    let children
    try { children = fsReadDir(projectDir) } catch { continue }
    for (const child of children) {
      if (!child.isDirectory()) continue
      map.set(child.name, { dir: path.join(projectDir, child.name), projectDir, projectKey: entry.name })
    }
  }
  return map
}

function liveSessionCount (ctx, ids) {
  if (!ctx || !ids || !ids.length) return 0
  try {
    const sessions = ctx.get('sessions')
    if (!sessions || typeof sessions.get !== 'function') return 0
    let n = 0
    for (const id of ids) if (sessions.get(id) !== undefined) n++
    return n
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------------------
// 会话级操作：列出 / 删除 / 恢复单个会话（含侧边栏「未分组」里的游离会话）
// ---------------------------------------------------------------------------

const SESSION_LOG_RE = /^session(?:\.v\d+)?\.jsonl\.zstd$/

/** 读会话日志的第一帧（header 行），拿到 cwd / createdAt。失败返回 null。 */
const ZSTD_MAGIC_BUF = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function readSessionHeader (file) {
  try {
    const buf = fs.readFileSync(safeLong(file))
    const next = buf.indexOf(ZSTD_MAGIC_BUF, 4)
    const end = next < 0 ? buf.length : next
    const text = zlib.zstdDecompressSync(buf.subarray(0, end)).toString('utf8')
    const line = text.split('\n')[0]
    return JSON.parse(line)
  } catch { return null }
}

/** 逐帧解压整个会话日志（会话日志是多帧 zstd 拼接）。 */
function decompressSessionLog (file) {
  const buf = fs.readFileSync(safeLong(file))
  let off = 0
  let text = ''
  while (off < buf.length) {
    const next = buf.indexOf(ZSTD_MAGIC_BUF, off + 4)
    const end = next < 0 ? buf.length : next
    try { text += zlib.zstdDecompressSync(buf.subarray(off, end)).toString('utf8') } catch { /* 跳过坏帧 */ }
    off = end
  }
  return text
}

/** 尽量从日志里挖一个像标题的东西（第一条用户消息的前若干字）。 */
function extractSessionTitle (file) {
  try {
    const text = decompressSessionLog(file)
    for (const line of text.split('\n')) {
      if (!line || !line.includes('"user/message"')) continue
      let o
      try { o = JSON.parse(line) } catch { continue }
      const content = o && o.data && o.data.content
      if (!Array.isArray(content)) continue
      const t = content.find((c) => c && c.type === 'text' && c.text)
      if (t && t.text.trim()) {
        // 跳过 DSH 的系统提示类文本（Time sampled / <system-reminder>）
        const raw = t.text.trim()
        if (/^(Time sampled|\[Attachment|<)/.test(raw)) continue
        return raw.replace(/\s+/g, ' ').slice(0, 48)
      }
    }
  } catch { /* 忽略 */ }
  return ''
}

/**
 * 列出所有会话（包括没有被任何工作区登记的「未分组」会话）。
 * @returns {{sessions: object[]}}
 */
function listSessions (home, ctx) {
  const dirs = scanSessionDirs(home)
  let doc
  try { doc = readRegistry(home) } catch { doc = { tables: { workspaces: {} }, global: {} } }

  // sessionId -> 所属工作区标题（可能被多个登记，取第一个）
  const ownerBySession = new Map()
  for (const [id, rec] of Object.entries(doc.tables.workspaces || {})) {
    for (const sid of (rec && rec.sessionIds) || []) {
      if (!ownerBySession.has(sid)) {
        ownerBySession.set(sid, { workspaceId: id, title: String(rec.title || '') })
      }
    }
  }

  const archived = new Set(doc.global && Array.isArray(doc.global.archivedSessionIds) ? doc.global.archivedSessionIds : [])
  const pinned = new Set(doc.global && Array.isArray(doc.global.pinnedSessionIds) ? doc.global.pinnedSessionIds : [])

  const sessions = []
  for (const [sid, info] of dirs) {
    let files = []
    try { files = fsReaddirNames(info.dir) } catch { continue }
    const log = files.find((f) => SESSION_LOG_RE.test(f))
    let bytes = 0
    for (const f of files) {
      try { bytes += fs.statSync(safeLong(path.join(info.dir, f))).size } catch { /* 忽略 */ }
    }
    // 文件夹里除了日志还有别的东西（附件、临时文件）就是「有额外内容」，删前要提醒
    const extra = files.filter((f) => !SESSION_LOG_RE.test(f))
    const header = log ? readSessionHeader(path.join(info.dir, log)) : null
    const owner = ownerBySession.get(sid) || null
    sessions.push({
      sessionId: sid,
      dir: info.dir,
      logFile: log || '',
      bytes,
      fileCount: files.length,
      extraFiles: extra.length,
      cwd: header && typeof header.cwd === 'string' ? header.cwd : '',
      createdAt: header && header.createdAt ? Number(header.createdAt) : null,
      title: extractSessionTitle(path.join(info.dir, log || '')),
      workspaceId: owner ? owner.workspaceId : null,
      workspaceTitle: owner ? owner.title : '',
      ungrouped: !owner,
      archived: archived.has(sid),
      pinned: pinned.has(sid),
      live: liveSessionCount(ctx, [sid]) > 0
    })
  }

  // 未分组的排前面（用户最想找的就是这些），其余按创建时间倒序
  sessions.sort((a, b) => {
    if (a.ungrouped !== b.ungrouped) return a.ungrouped ? -1 : 1
    return (b.createdAt || 0) - (a.createdAt || 0)
  })
  return { sessions, total: sessions.length, ungrouped: sessions.filter((s) => s.ungrouped).length }
}

/**
 * 删除若干会话：备份 → 从所有工作区登记里摘掉 → 删磁盘目录。
 * @param {string[]} sessionIds
 */
async function removeSessions (home, ctx, sessionIds) {
  const ids = Array.isArray(sessionIds) ? sessionIds.filter((x) => typeof x === 'string') : []
  if (!ids.length) throw new Error('没有选择会话')

  const all = listSessions(home, ctx).sessions
  const byId = new Map(all.map((s) => [s.sessionId, s]))
  const missing = ids.filter((id) => !byId.has(id))
  const targets = ids.map((id) => byId.get(id)).filter(Boolean)

  // 备份：每个会话一个独立目录，和历史备份保持一致
  const backups = []
  for (const t of targets) {
    try {
      const dir = uniqueBackupDir(home)
      fsMkdir(dir)
      const dest = path.join(dir, 'session', t.sessionId)
      fsMkdir(dest)
      for (const f of walkFiles(t.dir)) {
        const rel = path.relative(t.dir, f)
        const out = path.join(dest, rel)
        fsMkdir(path.dirname(out))
        fsCopyFile(f, out)
      }
      const registry = workspacesFile(home)
      if (isFile(registry)) fsCopyFile(registry, path.join(dir, 'workspace.json'))
      writeJsonAtomic(path.join(dir, 'manifest.json'), {
        createdAt: new Date().toISOString(),
        workDir: '',
        sessionDirs: [t.sessionId],
        files: [],
        kind: 'session',
        sessionId: t.sessionId,
        sessionCwd: t.cwd,
        sessionTitle: t.title,
        sessionProjectKey: path.basename(t.dir.replace(/[\\/][^\\/]+$/, ''))
      })
      backups.push(dir)
    } catch (error) {
      throw new Error(`备份会话 ${t.sessionId} 失败，已中止：` + String(error && error.message ? error.message : error))
    }
  }

  // 摘登记
  let registryChanged = false
  const doc = readRegistry(home)
  const del = new Set(ids)
  for (const rec of Object.values(doc.tables.workspaces || {})) {
    if (rec && Array.isArray(rec.sessionIds)) {
      const next = rec.sessionIds.filter((x) => !del.has(x))
      if (next.length !== rec.sessionIds.length) { rec.sessionIds = next; registryChanged = true }
    }
  }
  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    const list = Array.isArray(doc.global[key]) ? doc.global[key] : []
    const next = list.filter((x) => !del.has(x))
    if (next.length !== list.length) { doc.global[key] = next; registryChanged = true }
  }
  if (registryChanged) writeJsonAtomic(workspacesFile(home), doc)

  // 删磁盘
  const results = []
  for (const t of targets) {
    let ok = false
    let error = ''
    try {
      fsRm(t.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
      if (exists(t.dir) && process.platform === 'win32') {
        const cleaned = await runCleanupScript(t.dir)
        if (!cleaned.ok) error = cleaned.error || '文件被占用'
      }
      ok = !exists(t.dir)
      if (!ok && !error) error = '仍存在'
    } catch (e) {
      error = String(e && e.message ? e.message : e)
    }
    results.push({ sessionId: t.sessionId, title: t.title, ok, error, dir: t.dir })
  }

  return {
    ok: results.every((r) => r.ok),
    total: ids.length,
    deleted: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    missing: missing.length,
    registryChanged,
    backups,
    results
  }
}

/** 列出「会话级」备份（manifest.kind === 'session'）。 */
function listSessionBackups (home) {
  const root = backupRoot(home)
  if (!isDir(root)) return { backups: [] }
  let entries
  try { entries = fsReadDir(root) } catch { return { backups: [] } }
  const backups = []
  for (const e of entries) {
    if (!e.isDirectory() || !BACKUP_ID_RE.test(e.name)) continue
    const dir = path.join(root, e.name)
    const mf = readJson(path.join(dir, 'manifest.json'), null)
    if (!mf || mf.kind !== 'session') continue
    let files = 0
    const sdir = path.join(dir, 'session', String(mf.sessionId || ''))
    if (isDir(sdir)) { try { files = walkFiles(sdir).length } catch { files = 0 } }
    backups.push({
      id: e.name,
      sessionId: String(mf.sessionId || ''),
      title: String(mf.sessionTitle || ''),
      cwd: String(mf.sessionCwd || ''),
      createdAt: mf.createdAt || null,
      files,
      problem: isDir(sdir) ? '' : '备份里缺会话目录'
    })
  }
  backups.sort((a, b) => String(b.id).localeCompare(String(a.id)))
  return { backups }
}

/**
 * 恢复会话：把备份里的会话目录放回 sessions/<按 cwd 推导的项目目录>/<会话ID>/。
 * 只写不删；目标已存在就跳过（除非 merge）。
 */
function restoreSessionBackups (home, ctx, backupIds, options) {
  const opts = options || {}
  const merge = opts.merge === true
  const ids = Array.isArray(backupIds) ? backupIds.filter((x) => typeof x === 'string') : []
  if (!ids.length) throw new Error('没有选择备份')

  const results = []
  for (const id of ids) {
    let dir
    try { dir = resolveBackupDir(home, id) } catch (e) {
      results.push({ ok: false, backupId: id, title: id, error: String(e && e.message ? e.message : e) })
      continue
    }
    const mf = readJson(path.join(dir, 'manifest.json'), null)
    if (!mf || mf.kind !== 'session') {
      results.push({ ok: false, backupId: id, title: id, error: '不是会话级备份' })
      continue
    }
    const sessionId = String(mf.sessionId || '')
    const src = path.join(dir, 'session', sessionId)
    if (!sessionId || !isDir(src)) {
      results.push({ ok: false, backupId: id, title: mf.sessionTitle || id, error: '备份里缺会话目录' })
      continue
    }
    const cwd = String(mf.sessionCwd || opts.cwd || '')
    if (!cwd) {
      results.push({ ok: false, backupId: id, title: mf.sessionTitle || id, error: '备份没有记录会话的工作目录，无法确定放回位置' })
      continue
    }
    let key
    try { key = projectKeyOf(cwd) } catch (e) {
      results.push({ ok: false, backupId: id, title: mf.sessionTitle || id, error: '推导项目目录失败：' + String(e && e.message ? e.message : e) })
      continue
    }
    const dest = path.join(sessionsRoot(home), key, sessionId)
    if (isDir(dest) && !merge) {
      results.push({ ok: false, skipped: true, backupId: id, title: mf.sessionTitle || id, error: '本机已存在这个会话，跳过（可勾选「覆盖」）' })
      continue
    }
    try {
      fsMkdir(dest)
      let n = 0
      for (const f of walkFiles(src)) {
        const rel = path.relative(src, f)
        const out = path.join(dest, rel)
        fsMkdir(path.dirname(out))
        fsCopyFile(f, out)
        n++
      }
      results.push({ ok: true, backupId: id, title: mf.sessionTitle || sessionId, sessionId, filesWritten: n, target: dest, cwd })
    } catch (e) {
      results.push({ ok: false, backupId: id, title: mf.sessionTitle || id, error: String(e && e.message ? e.message : e) })
    }
  }
  const restoredCount = results.filter((r) => r.ok).length
  const failedCount = results.filter((r) => !r.ok && !r.skipped).length
  const skippedCount = results.filter((r) => r.skipped).length
  return {
    // 有失败、或一个都没恢复（全被跳过），都不算成功
    ok: failedCount === 0 && restoredCount > 0,
    total: results.length,
    restored: restoredCount,
    failed: failedCount,
    skipped: skippedCount,
    results
  }
}


// ---------------------------------------------------------------------------
// 安全检查
// ---------------------------------------------------------------------------

/**
 * 判断 target 能不能被删，返回一个判定函数 check(target)。
 *
 * 允许的根：
 *   · 用户主目录（再按下面的禁区排除）
 *   · 工作区内任一工作目录的上级目录（只取真实存在、且不在主目录/DSH 数据目录里的那些），
 *     这样 D:\Harness Record 的工作不用重新登记也删得掉。
 *
 * 禁区（任何情况下都拒绝）：
 *   · 盘符根目录本身、未规范化的路径
 *   · 用户主目录、DSH 数据目录（.dsh）及其上下级
 *   · 同时登记为工作区的容器目录：它下面还登记着别的工作时，删它会连带删掉那些工作，
 *     这种由预览里的 blocker 拦住，不让整目录删除。
 */
function makePathChecker (items) {
  const userHomeRaw = process.env.USERPROFILE || process.env.HOME || os.homedir() || ''
  const userHome = userHomeRaw ? (realpathSafe(userHomeRaw) || userHomeRaw) : ''
  const homes = unique([dshHome(), userHomeRaw ? path.join(userHomeRaw, '.dsh') : ''].filter(Boolean))
  const paths = unique(items.map((it) => it.path).filter(Boolean))
  const roots = [userHome]
  for (const p of paths) {
    // 3 层足够覆盖 D:\Harness Record\0_XXX\"工作" 这种布局；更短的链留给下面通用的
    // 「直系祖先」判断（容器本身不在别的工作的链上时，它就是别人的祖先）。
    let parent = path.dirname(p)
    for (let depth = 0; depth < 3; depth++) {
      if (!parent || isRootDir(parent)) break
      if (userHome && inside(parent, userHome)) break
      if (homes.some((h) => inside(parent, h) || inside(h, parent))) break
      roots.push(parent)
      parent = path.dirname(parent)
    }
  }
  const rootList = unique(roots).filter((r) => !isRootDir(r))

  /**
   * @param {string} target - 要检查的路径
   * @param {{ guardSelf?: boolean }} [options] - guardSelf=false 时跳过「插件自身/DSH 安装目录/Host cwd」
   *   这几条只针对**删除**；恢复只写不删，父目录是插件目录的上级也必须放行，
   *   否则会把 D:\Harness Record\0_XXX 这类恢复目标全部误拦。
   */
  return function check (target, options) {
    const guardSelf = !options || options.guardSelf !== false
    if (!target || typeof target !== 'string') return { ok: false, reason: '路径为空' }
    const trimmed = target.trim()
    if (!path.isAbsolute(trimmed)) return { ok: false, reason: '不是绝对路径' }
    const normalized = path.normalize(trimmed)
    if (norm(normalized) !== norm(trimmed)) {
      return { ok: false, reason: '路径没有规范化（包含 ../ 或多余的 . /..），为防止误删已拒绝' }
    }
    if (isRootDir(normalized)) return { ok: false, reason: '不能删除盘符根目录' }

    const real = realpathSafe(normalized)
    const probe = real === null ? normalized : real
    if (real !== null && isRootDir(real)) return { ok: false, reason: '不能删除盘符根目录' }

    if (guardSelf) {
      // 插件自己的代码目录：绝不能删。曾经因为它同时登记成一个工作，
      // 「全选删除」把插件自己删掉了（插件是 link 安装的，源码没了插件也就没了）。
      const realSelf = realpathSafe(HERE) || HERE
      if (inside(probe, realSelf) || inside(realSelf, probe)) {
        return { ok: false, reason: '这是「工作删除」插件自己的代码目录，删掉插件就没了，已拒绝' }
      }

      // DSH 自身的安装目录（app.asar / CLI 包）同样不能删。
      for (const key of ['DSH_INSTALL_DIR', 'DSH_PROFILE_DIR']) {
        const raw = process.env[key]
        if (!raw) continue
        const realInst = realpathSafe(raw) || raw
        if (inside(probe, realInst) || inside(realInst, probe)) {
          return { ok: false, reason: '目标是 DSH 自身的安装/配置目录，绝不能删' }
        }
      }

      // Host 进程的工作目录：删掉它的上级会让 DSH 处在半坏状态（Windows 上也删不掉）。
      const cwdRaw = process.cwd()
      if (cwdRaw) {
        const realCwd = realpathSafe(cwdRaw) || cwdRaw
        if (inside(realCwd, probe)) {
          return { ok: false, reason: '目标是 DSH 当前工作目录（或其上级），删掉会让 DSH 异常，已拒绝' }
        }
      }
    }

    if (userHome && (norm(probe) === norm(userHome) || inside(userHome, probe))) {
      return { ok: false, reason: '目标是用户主目录（或其上级），绝不能删' }
    }
    for (const h of homes) {
      const realHome = realpathSafe(h) || h
      if (inside(probe, realHome) || inside(realHome, probe)) {
        return { ok: false, reason: '目标是 DSH 数据目录（或其上级），绝不能删' }
      }
    }
    const backupPath = path.join(dshHome(), 'storages', 'work-deleter')
    if (inside(probe, backupPath)) return { ok: false, reason: '目标是本插件的备份目录' }

    const insideAllowed = rootList.some((root) => {
      const realRoot = realpathSafe(root) || root
      return inside(probe, realRoot) && norm(probe) !== norm(realRoot)
    })
    if (!insideAllowed) {
      return {
        ok: false,
        reason: '目标不在用户目录或任何本机工作区所在的目录里，为安全起见已拒绝（请先把它登记为工作区再删除）'
      }
    }
    if (real === null) return { ok: false, gone: true, reason: '目标不存在或无法解析真实路径' }
    return { ok: true, real }
  }
}

// ---------------------------------------------------------------------------
// 清点：一个工作到底会删掉什么
// ---------------------------------------------------------------------------

function collectInventory (home, ctx) {
  const doc = readRegistry(home)
  const table = doc.tables.workspaces
  const order = Array.isArray(doc.global.workspaceIds) ? doc.global.workspaceIds : Object.keys(table)
  const sessionDirs = scanSessionDirs(home)
  const schedules = readSchedules(home)
  const arMap = new Map()

  for (const [sessionId, info] of sessionDirs) arMap.set(sessionId, info)

  const items = order.map((id) => {
    const record = table[id] || {}
    const p = String(record.path || '')
    const declared = Array.isArray(record.sessionIds) ? record.sessionIds.filter((x) => typeof x === 'string') : []
    const key = p ? projectKeyOf(p) : ''
    const projectDir = key ? path.join(sessionsRoot(home), key) : ''
    const projectSessionIds = projectDir && isDir(projectDir)
      ? (() => {
          try {
            return fsReadDir(projectDir)
              .filter((d) => d.isDirectory())
              .map((d) => d.name)
              .filter((name) => !name.startsWith('.'))
          } catch { return [] }
        })()
      : []
    const sessionIds = unique([...declared, ...projectSessionIds])
    const sessions = sessionIds.map((sessionId) => {
      const found = arMap.get(sessionId)
      const inProjectDir = projectDir && found && samePath(found.projectDir, projectDir)
      const dir = inProjectDir ? found.dir : (declared.includes(sessionId) && found ? found.dir : null)
      let bytes = 0
      let files = 0
      if (dir && isDir(dir)) {
        const size = dirSize(dir)
        bytes = size.bytes
        files = size.files
      }
      return {
        sessionId,
        dir: dir || null,
        elsewhere: Boolean(dir && !inProjectDir),
        inProjectDir: Boolean(inProjectDir),
        bytes,
        files,
        missing: !dir
      }
    })
    let bytes = 0
    let fileCount = 0
    const dirExists = p ? isDir(p) : false
    if (dirExists) {
      const size = dirSize(p)
      bytes = size.bytes
      fileCount = size.files
    }
    return {
      id,
      title: String(record.title || ''),
      path: p,
      dirExists,
      bytes,
      fileCount,
      createdAt: record.createdAt || null,
      updatedAt: record.updatedAt || null,
      sessions,
      sessionCount: sessions.length,
      projectDir,
      projectKey: key,
      projectDirExists: Boolean(projectDir && isDir(projectDir)),
      otherProjectSessions: projectDir && isDir(projectDir)
        ? Math.max(0, countEntries(projectDir) - projectSessionIds.length)
        : 0,
      liveSessions: liveSessionCount(ctx, sessionIds),
      archivedSessions: sessionIds.filter((id) => (doc.global.archivedSessionIds || []).includes(id)).length,
      pinnedSessions: sessionIds.filter((id) => (doc.global.pinnedSessionIds || []).includes(id)).length,
      // 这个工作是不是「工作删除」插件自己的代码目录（是的话永远不许删）
      isSelf: Boolean(p) && (inside(p, HERE) || inside(HERE, p)),
      schedules: schedules.filter((s) => s.sessionIds.some((id) => sessionIds.includes(id)))
    }
  })

  const allPaths = items.map((it) => it.path).filter(Boolean)
  return { items, check: makePathChecker(items), home, allPaths }
}

// ---------------------------------------------------------------------------
// 预览：删除前的清点结果
// ---------------------------------------------------------------------------

function preview (home, ctx, workspaceId) {
  const inventory = collectInventory(home, ctx)
  const item = inventory.items.find((it) => it.id === workspaceId)
  if (!item) throw new Error('工作区记录不存在（可能已被删除）')
  return buildPlan(home, inventory, item)
}

/**
 * 一次清点多处工作：共用同一份 inventory（扫描会话目录、算体积都只做一次），
 * 否则多选时每个 item 各扫一遍会很慢。
 * @param {string[]} workspaceIds
 */
function previewMany (home, ctx, workspaceIds) {
  const ids = Array.isArray(workspaceIds) ? workspaceIds.filter((x) => typeof x === 'string') : []
  if (!ids.length) throw new Error('没有选择工作')
  const inventory = collectInventory(home, ctx)
  const byId = new Map(inventory.items.map((it) => [it.id, it]))
  const missing = ids.filter((id) => !byId.has(id))
  if (missing.length) {
    throw new Error(`有 ${missing.length} 个工作区记录已不存在（可能刚被删除）：${missing.join(', ')}`)
  }
  return { plans: ids.map((id) => buildPlan(home, inventory, byId.get(id))) }
}

function buildPlan (home, inventory, item) {
  const check = item.path
    ? inventory.check(item.path)
    : { ok: false, reason: '登记里没有工作目录路径' }

  const blockers = []
  if (!item.path) blockers.push('登记里没有工作目录路径')
  if (item.schedules.length) {
    const active = item.schedules.filter((s) => s.status === 'active')
    if (active.length) {
      blockers.push(`有 ${active.length} 个活动的定时任务引用这个工作的会话（${active.map((s) => s.title).join('、')}），请先暂停或删除定时任务`)
    }
  }
  // 工作目录里还挂着别的已登记工作（容器目录）→ 绝不整目录删除。
  const nested = inventory.items
    .filter((other) => other.id !== item.id && other.path && item.path && inside(other.path, item.path))
    .map((other) => other.title || other.path)
  if (nested.length && item.dirExists) {
    blockers.push(`这个目录下还登记着 ${nested.length} 个其他工作（${nested.slice(0, 4).join('、')}${nested.length > 4 ? ' 等' : ''}），删除它会连带删掉它们。请先分别删除这些工作，或在文件管理器里手动整理。`)
  }
  const safety = []
  const pathBlocked = Boolean(item.path) && (!check.ok || Boolean(check.gone))
  const canDelete = !pathBlocked
  if (item.path && !check.ok && !check.gone) safety.push('工作目录不会被删除：' + check.reason)
  if (item.path && check.ok === false && check.gone) {
    safety.push('工作目录已不存在 —— 这只清理登记与会话，不会删除任何文件夹')
  }
  const otherSessions = item.sessions.filter((s) => s.elsewhere)
  if (otherSessions.length) {
    safety.push(`${otherSessions.length} 个会话的目录不在这个工作的会话目录里，这些不会动`)
  }
  if (item.liveSessions > 0) {
    safety.push(`${item.liveSessions} 个会话当前是打开的；删完后请重启 DSH`)
  }
  if (item.archivedSessions > 0 || item.pinnedSessions > 0) {
    safety.push('会同时清掉这些会话的归档/置顶标记')
  }

  const sessionBytes = item.sessions.reduce((sum, s) => sum + s.bytes, 0)
  const sessionFiles = item.sessions.reduce((sum, s) => sum + s.files, 0)

  return {
    workspace: item,
    delete: {
      dir: item.path || '',
      dirWillDelete: canDelete && item.dirExists,
      dirExists: item.dirExists,
      sessionDirs: item.sessions.filter((s) => s.dir).map((s) => s.dir),
      sessionsMissing: item.sessions.filter((s) => !s.dir).length,
      registryEntry: item.id
    },
    totals: {
      bytes: item.bytes + sessionBytes,
      files: item.fileCount + sessionFiles,
      sessions: item.sessionCount
    },
    blockers,
    safety,
    canDelete,
    reason: check.ok ? '' : String(check.reason || ''),
    backupDir: backupRoot(home)
  }
}

// ---------------------------------------------------------------------------
// 备份
// ---------------------------------------------------------------------------

function backupStamp () {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * 每次删除一个独立的备份目录。批量删除往往在同一秒内完成，
 * 只用「秒级时间戳」会让多个工作撞进同一个文件夹（manifest 互相覆盖、内容混在一起），
 * 所以重名时追加序号。
 */
function uniqueBackupDir (home) {
  const base = path.join(backupRoot(home), `backup-${backupStamp()}`)
  let dir = base
  let n = 2
  while (exists(dir)) {
    dir = `${base}-${n}`
    n += 1
  }
  return dir
}

function backup (home, dirToBackup, sessionDirs) {
  const dir = uniqueBackupDir(home)
  fsMkdir(dir)
  const manifest = { createdAt: new Date().toISOString(), workDir: dirToBackup, sessionDirs, files: [] }
  const targetRoot = path.join(dir, 'workdir')
  if (dirToBackup && isDir(dirToBackup)) {
    fsMkdir(targetRoot)
    for (const file of walkFiles(dirToBackup)) {
      const rel = path.relative(dirToBackup, file)
      const dest = path.join(targetRoot, rel)
      fsMkdir(path.dirname(dest))
      fsCopyFile(file, dest)
      manifest.files.push(rel.split(path.sep).join('/'))
    }
  }
  const sessRoot = path.join(dir, 'sessions')
  for (const sd of sessionDirs) {
    if (!isDir(sd)) continue
    const dest = path.join(sessRoot, path.basename(sd))
    fsMkdir(dest)
    for (const file of walkFiles(sd)) {
      const rel = path.relative(sd, file)
      const out = path.join(dest, rel)
      fsMkdir(path.dirname(out))
      fsCopyFile(file, out)
    }
  }
  const registry = workspacesFile(home)
  if (isFile(registry)) fsCopyFile(registry, path.join(dir, 'workspace.json'))
  const schedule = scheduleFile(home)
  if (isFile(schedule)) fsCopyFile(schedule, path.join(dir, 'schedule.json'))
  writeJsonAtomic(path.join(dir, 'manifest.json'), manifest)
  return { dir, fileCount: manifest.files.length }
}

function walkFiles (root) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const cur = stack.pop()
    let items
    try { items = fsReadDir(cur) } catch { continue }
    for (const it of items) {
      const abs = path.join(cur, it.name)
      if (it.isDirectory()) stack.push(abs)
      else out.push(abs)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 会话日志体检
//
// DSH 的会话日志是「多帧 zstd」：一帧是刚打开时的头部，之后每次追加都是一帧。
// 恢复时如果只当成单个压缩流处理，就会丢掉第一帧之后的所有内容。
// 这里按 zstd 帧魔数切分、逐帧解压再拼回，确保读到完整历史。
//
// 体检重点：assistant 消息里的 reasoning 块必须带 signature（thinking 模式要求
// 原样回传 content[].thinking）。缺签名的消息会让后续每一次请求都失败——而且
// 会被报成 TRANSPORT，看起来像网络问题，实际是这段历史自己坏了。
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

/** 按 zstd 帧边界切出每一帧的 [start, end)。 */
function splitZstdFrames (buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return []
  if (!ZSTD_MAGIC.every((b, i) => buf[i] === b)) return []
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (ZSTD_MAGIC.every((b, k) => buf[i + k] === b)) starts.push(i)
  }
  const frames = []
  for (let k = 0; k < starts.length; k++) {
    frames.push({ start: starts[k], end: k + 1 < starts.length ? starts[k + 1] : buf.length })
  }
  return frames
}

/** 逐帧解压并拼成完整文本；任何一帧坏掉就返回 error。 */
function readSessionText (file) {
  let buf
  try { buf = fs.readFileSync(safeLong(file)) } catch (error) {
    return { ok: false, error: '读不到会话日志：' + String(error && error.message ? error.message : error) }
  }
  const frames = splitZstdFrames(buf)
  if (!frames.length) return { ok: false, error: '不是 zstd 会话日志' }
  const parts = []
  for (let k = 0; k < frames.length; k++) {
    const f = frames[k]
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(f.start, f.end)))
    } catch (error) {
      return { ok: false, error: `第 ${k + 1}/${frames.length} 帧解压失败：${String(error && error.message ? error.message : error)}` }
    }
  }
  const text = Buffer.concat(parts).toString('utf8')
  return { ok: true, text, frames: frames.length }
}

/** 扫描会话文本：返回记录数、缺签名的 reasoning 块、未闭合的轮次。 */
function inspectSessionText (text) {
  const lines = String(text || '').split('\n')
  const report = {
    records: 0,
    badLines: 0,
    reasoningBlocks: 0,
    unsignedReasoning: [],   // 缺 signature 的 { seq, turn, step }
    openTurns: []            // turn/start 多于 turn/end 的 { turn }
  }
  const started = []
  const ended = []
  for (const line of lines) {
    if (!line.trim()) continue
    let rec
    try { rec = JSON.parse(line) } catch { report.badLines++; continue }
    report.records++
    const data = rec.data || {}
    if (rec.type === 'turn/start' && typeof data.turn === 'number') started.push(data.turn)
    if (rec.type === 'turn/end' && typeof data.turn === 'number') ended.push(data.turn)
    if (rec.type !== 'assistant/message') continue
    const msg = data.message || {}
    const content = Array.isArray(msg.content) ? msg.content : []
    const replay = msg.source && msg.source.replayState
    const blocks = replay && Array.isArray(replay.blocks) ? replay.blocks : []
    content.forEach((block, i) => {
      if (!block || block.type !== 'reasoning') return
      report.reasoningBlocks++
      const sig = blocks[i] && blocks[i].signature
      if (!sig) {
        report.unsignedReasoning.push({ seq: rec.seq, turn: data.turn, step: data.step })
      }
    })
  }
  // 有开始没结束的轮次（恢复出来会一直挂着「进行中」）
  const openCount = new Map()
  for (const t of started) openCount.set(t, (openCount.get(t) || 0) + 1)
  for (const t of ended) openCount.set(t, (openCount.get(t) || 0) - 1)
  for (const [turn, n] of openCount) if (n > 0) report.openTurns.push({ turn })
  return report
}

/**
 * 修好一份会话文本：给缺签名的 reasoning 块补一个占位签名。
 * 这些消息从来没有被服务端确认过（否则就会有签名），所以补占位签名是安全的：
 * 只让结构重新合法，不会伪造任何模型输出。
 */
function repairSessionText (text) {
  const lines = String(text || '').split('\n')
  let patched = 0
  const out = lines.map((line) => {
    if (!line.trim()) return line
    let rec
    try { rec = JSON.parse(line) } catch { return line }
    if (rec.type !== 'assistant/message') return line
    const data = rec.data || {}
    const msg = data.message || {}
    const content = Array.isArray(msg.content) ? msg.content : []
    const hasReasoning = content.some((b) => b && b.type === 'reasoning')
    if (!hasReasoning) return line
    const replay = msg.source && msg.source.replayState
    const blocks = replay && Array.isArray(replay.blocks) ? replay.blocks : []
    let dirty = false
    const nextBlocks = content.map((block, i) => {
      const existing = blocks[i]
      if (!block || block.type !== 'reasoning') return existing || { type: block && block.type }
      if (existing && existing.signature) return existing
      dirty = true
      return { type: 'reasoning', signature: `dsh-repair-${rec.seq === undefined ? 'unknown' : rec.seq}` }
    })
    if (!dirty) return line
    patched++
    msg.source = msg.source || {}
    msg.source.replayState = {
      response: (replay && replay.response) || {
        kind: 'deepseek-messages',
        version: 1,
        model: msg.source.model || 'deepseek-flash'
      },
      blocks: nextBlocks
    }
    rec.data.message = msg
    return JSON.stringify(rec)
  })
  return { text: out.join('\n'), patched }
}

/** 把文本写成「头部一帧 + 其余一帧」的 zstd 会话日志（与 DSH 的追加写法一致）。 */
function writeSessionText (file, text) {
  const records = String(text || '').split('\n').filter((l) => l.trim())
  if (!records.length) throw new Error('会话文本是空的，拒绝写入')
  const head = records[0] + '\n'
  const rest = records.slice(1).map((l) => l + '\n').join('')
  const chunks = [zlib.zstdCompressSync(Buffer.from(head, 'utf8'))]
  if (rest.length) chunks.push(zlib.zstdCompressSync(Buffer.from(rest, 'utf8')))
  fsMkdir(path.dirname(file))
  fsWriteFile(file, Buffer.concat(chunks))
  return chunks.length
}

// ---------------------------------------------------------------------------
// 恢复：从备份目录还原工作、目录结构、会话与登记
// ---------------------------------------------------------------------------

/** 备份目录名只允许我们生成的格式，避免被路径穿越利用。 */
const BACKUP_ID_RE = /^backup-[0-9A-Za-z_-]+$/

function resolveBackupDir (home, id) {
  const name = String(id || '')
  if (!BACKUP_ID_RE.test(name)) throw new Error('备份标识不合法：' + name)
  const dir = path.join(backupRoot(home), name)
  if (!isDir(dir)) throw new Error('找不到这个备份：' + name)
  const rootReal = realpathSafe(backupRoot(home))
  const dirReal = realpathSafe(dir)
  if (!rootReal || !dirReal || !inside(dirReal, rootReal)) {
    throw new Error('备份目录不在备份区里，已拒绝：' + name)
  }
  return dir
}

function readManifest (dir) {
  const manifest = readJson(path.join(dir, 'manifest.json'), null)
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('这个备份缺少 manifest.json，无法安全恢复')
  }
  return {
    createdAt: manifest.createdAt || null,
    workDir: typeof manifest.workDir === 'string' ? manifest.workDir : '',
    sessionDirs: Array.isArray(manifest.sessionDirs) ? manifest.sessionDirs.filter((x) => typeof x === 'string') : [],
    files: Array.isArray(manifest.files) ? manifest.files.filter((x) => typeof x === 'string') : []
  }
}

/** 备份里那份 workspace.json 中，path 对得上的登记记录（恢复时用它还原标题和会话归属）。 */
function registryRecordFromBackup (dir, workDir) {
  const doc = readJson(path.join(dir, 'workspace.json'), null)
  if (!doc || !doc.tables || !doc.tables.workspaces) return null
  for (const [id, record] of Object.entries(doc.tables.workspaces)) {
    if (!record || typeof record.path !== 'string') continue
    if (workDir && norm(record.path) === norm(workDir)) {
      return {
        id,
        title: String(record.title || ''),
        sessionIds: Array.isArray(record.sessionIds) ? record.sessionIds.filter((x) => typeof x === 'string') : [],
        createdAt: record.createdAt || null,
        updatedAt: record.updatedAt || null
      }
    }
  }
  return null
}

function listBackups (home) {
  const root = backupRoot(home)
  if (!isDir(root)) return { backups: [] }
  let entries
  try { entries = fsReadDir(root) } catch { return { backups: [] } }
  const backups = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !BACKUP_ID_RE.test(entry.name)) continue
    const dir = path.join(root, entry.name)
    let manifest = null
    let problem = ''
    try {
      manifest = readManifest(dir)
    } catch (error) {
      problem = String(error && error.message ? error.message : error)
    }
    const record = manifest ? registryRecordFromBackup(dir, manifest.workDir) : null
    const sessionIds = manifest
      ? manifest.sessionDirs.map((d) => path.basename(d)).filter(Boolean)
      : []
    let workFiles = 0
    const workSub = path.join(dir, 'workdir')
    if (isDir(workSub)) {
      try { workFiles = walkFiles(workSub).length } catch { workFiles = 0 }
    }
    backups.push({
      id: entry.name,
      createdAt: manifest ? manifest.createdAt : null,
      workDir: manifest ? manifest.workDir : '',
      title: record ? record.title : (manifest && manifest.workDir ? path.basename(manifest.workDir) : ''),
      workFiles,
      sessions: sessionIds.length,
      hasRecord: Boolean(record),
      hasWorkdir: isDir(workSub),
      problem
    })
  }
  backups.sort((a, b) => String(b.id).localeCompare(String(a.id)))
  return { backups }
}

/**
 * 校验「恢复到哪个目录」：只写不删，但仍不允许写进禁区。
 * 与删除护栏共用同一套允许根，另外要求父目录存在（否则会凭空造出一串目录）。
 * 注意：这里要放行「插件目录的上级」——恢复只写不删，父目录是插件目录的父级没有风险，
 * 不然 D:\Harness Record\0_XXX 这类目标会被自己的护栏全部误拦。
 */
function checkRestoreTarget (home, ctx, target) {
  const inventory = collectInventory(home, ctx)
  const raw = String(target || '').trim()
  if (!raw) throw new Error('没有指定恢复目录')
  if (!path.isAbsolute(raw)) throw new Error('恢复目录必须是绝对路径')
  const normalized = path.normalize(raw)
  if (path.parse(normalized).root === normalized) throw new Error('不能恢复到盘符根目录')

  // 唯独不允许把文件直接写进插件自己的代码目录里（会覆盖插件文件）。
  const realSelf = realpathSafe(HERE) || HERE
  const probeSelf = realpathSafe(normalized)
  if (probeSelf && (inside(probeSelf, realSelf) || norm(probeSelf) === norm(realSelf))) {
    return { ok: false, reason: '不能恢复到「工作删除」插件自己的代码目录里' }
  }

  const parent = path.dirname(normalized)
  const verdict = inventory.check(parent, { guardSelf: false })
  if (!verdict.ok) {
    return { ok: false, reason: '父目录不在允许写入的范围：' + String(verdict.reason || '未知原因') }
  }
  return { ok: true, path: normalized, parent }
}

function buildRestorePlan (home, ctx, backupId, targetOverride) {
  const dir = resolveBackupDir(home, backupId)
  const manifest = readManifest(dir)
  const record = registryRecordFromBackup(dir, manifest.workDir)
  const target = String(targetOverride || manifest.workDir || '').trim()
  if (!target) throw new Error('这个备份没有记录原工作目录，请手动指定恢复目录')

  const check = checkRestoreTarget(home, ctx, target)
  const workSub = path.join(dir, 'workdir')
  const hasWorkdir = isDir(workSub)
  const workFiles = hasWorkdir ? walkFiles(workSub) : []

  const targetExists = isDir(target)
  let existingFiles = 0
  if (targetExists) {
    try { existingFiles = walkFiles(target).length } catch { existingFiles = 0 }
  }

  const sessionIds = manifest.sessionDirs.map((d) => path.basename(d)).filter(Boolean)
  const projectDir = sessionIds.length ? path.join(sessionsRoot(home), projectKeyOf(target)) : ''
  const sessions = sessionIds.map((sessionId) => {
    const src = path.join(dir, 'sessions', sessionId)
    const dest = projectDir ? path.join(projectDir, sessionId) : ''
    // 备份里的会话日志先体检：解不开 / 缺签名 / 轮次没闭合都要提前告诉用户，
    // 不要等恢复完打开会话才发现「发不出消息」。
    const logFile = path.join(src, 'session.v4.jsonl.zstd')
    let health = null
    if (isFile(logFile)) {
      const read = readSessionText(logFile)
      if (!read.ok) health = { ok: false, error: read.error }
      else {
        const report = inspectSessionText(read.text)
        health = {
          ok: report.unsignedReasoning.length === 0 && report.badLines === 0,
          records: report.records,
          frames: read.frames,
          badLines: report.badLines,
          unsignedReasoning: report.unsignedReasoning.length,
          openTurns: report.openTurns.length,
          repairable: report.unsignedReasoning.length > 0 || report.openTurns.length > 0
        }
      }
    }
    return {
      sessionId,
      sourceExists: isDir(src),
      destination: dest,
      destinationExists: Boolean(dest && isDir(dest)),
      health
    }
  })

  // 当前登记里是否已经有同一个路径 / 同一个 id
  const doc = readRegistry(home)
  const conflict = Object.entries(doc.tables.workspaces)
    .find(([, r]) => r && typeof r.path === 'string' && norm(r.path) === norm(target))
  const sameId = record ? Boolean(doc.tables.workspaces[record.id]) : false

  const blockers = []
  if (!check.ok) blockers.push(check.reason)
  if (!hasWorkdir && !sessions.length) blockers.push('这个备份里既没有工作目录内容，也没有会话，等于空的')

  // 「目标已存在」「会话已有日志」都不是拦截条件：恢复只写不删，
  // 默认跳过已存在的文件，勾选「允许覆盖」才替换。这里只作提示。
  const warnings = []
  if (targetExists && existingFiles > 0) {
    warnings.push(`目标目录已存在且有 ${existingFiles} 个文件：默认只补缺失的文件，不覆盖已有文件。`)
  }
  const sessionsBlockedCount = sessions.filter((s) => s.destinationExists).length
  if (sessionsBlockedCount > 0) {
    warnings.push(`${sessionsBlockedCount} 个会话在当前 DSH 里已经有日志，默认不覆盖。`)
  }
  if (!record) {
    warnings.push('备份里没有这个工作的登记记录，恢复时会按目录名新建一条登记。')
  }

  // 会话日志体检结果：坏掉的会话会让这个工作「发不出消息」且报成网络错误，
  // 必须在预览里说清楚，不能等用户恢复完才发现。
  const unhealthy = sessions.filter((s) => s.health && s.health.ok === false)
  const unsignedTotal = unhealthy.reduce((n, s) => n + (s.health.unsignedReasoning || 0), 0)
  const openTurnTotal = unhealthy.reduce((n, s) => n + (s.health.openTurns || 0), 0)
  const unrecoverable = unhealthy.filter((s) => s.health.error)
  if (unhealthy.length > 0) {
    warnings.push(`${unhealthy.length} 个会话日志有问题：恢复时会自动修复后再写入。`)
  }
  if (unsignedTotal > 0) {
    warnings.push(`其中 ${unsignedTotal} 条模型回复缺少 thinking 签名——这种历史会让后续每次对话都失败（报成「传输失败」）。恢复时会给它们补占位签名。`)
  }
  if (openTurnTotal > 0) {
    warnings.push(`${openTurnTotal} 个轮次没有正常结束（恢复后会话会显示「进行中」），恢复时会补上结束标记。`)
  }
  if (unrecoverable.length > 0) {
    warnings.push(`${unrecoverable.length} 个会话日志连解压都失败，只能原样写回，打开后可能无法继续对话。`)
  }

  return {
    backupId,
    createdAt: manifest.createdAt,
    backupDir: dir,
    originalPath: manifest.workDir,
    target,
    targetChanged: Boolean(manifest.workDir) && norm(manifest.workDir) !== norm(target),
    targetExists,
    existingFiles,
    willWriteFiles: workFiles.length,
    filesTotal: manifest.files.length,
    sessions,
    sessionsBlocked: sessions.filter((s) => s.destinationExists).length,
    sessionsUnhealthy: unhealthy.map((s) => ({
      sessionId: s.sessionId,
      error: s.health.error || '',
      badLines: s.health.badLines || 0,
      unsignedReasoning: s.health.unsignedReasoning || 0,
      openTurns: s.health.openTurns || 0,
      repairable: Boolean(s.health.repairable)
    })),
    record: record ? { id: record.id, title: record.title, sessionIds: record.sessionIds } : null,
    registration: conflict
      ? { action: 'exists', reason: `当前登记里已经有这个目录（${conflict[1].title || conflict[0]}），恢复后只写文件、不动登记` }
      : sameId
        ? { action: 'adopt', reason: '登记里还留有同一个 id，恢复时会补回顺序' }
        : { action: 'create', reason: '会在 workspace.json 里新增一条登记' },
    blockers,
    warnings,
    canRestore: blockers.length === 0,
    text: reachableText(manifest, workFiles.length, sessions.length)
  }
}

function reachableText (manifest, fileCount, sessionCount) {
  if (!fileCount) return '只有会话，没有工作文件'
  return `${fileCount} 个文件${sessionCount ? `、${sessionCount} 个会话` : ''}`
}

function restoreBackup (home, ctx, backupId, options) {
  const opts = options || {}
  const plan = buildRestorePlan(home, ctx, backupId, opts.targetPath)
  // 默认只补缺失的文件；merge 才覆盖同名文件。两种模式都只写不删。
  const merge = opts.merge === true
  if (plan.blockers.length > 0) {
    throw new Error(plan.blockers.join('\n'))
  }

  const dir = resolveBackupDir(home, backupId)
  const target = plan.target
  const written = { files: 0, skipped: 0 }
  const failures = []

  // 1) 还原工作目录树（只写，不删）
  const workSub = path.join(dir, 'workdir')
  if (isDir(workSub)) {
    for (const file of walkFiles(workSub)) {
      const rel = path.relative(workSub, file)
      const dest = path.join(target, rel)
      try {
        if (exists(dest) && !merge) { written.skipped += 1; continue }
        fsMkdir(path.dirname(dest))
        fsCopyFile(file, dest)
        written.files += 1
      } catch (error) {
        failures.push({ what: '文件', target: dest, error: String(error && error.message ? error.message : error) })
      }
    }
  }

  // 2) 还原会话：已有日志绝不覆盖；写回前先体检并修复
  const restoredSessions = []
  const skippedSessions = []
  const repairedSessions = []
  for (const item of plan.sessions) {
    if (!item.sourceExists || !item.destination) continue
    if (item.destinationExists && !merge) { skippedSessions.push(item.sessionId); continue }
    try {
      fsMkdir(item.destination)
      const srcDir = path.join(dir, 'sessions', item.sessionId)
      for (const file of walkFiles(srcDir)) {
        const rel = path.relative(srcDir, file)
        const out = path.join(item.destination, rel)
        fsMkdir(path.dirname(out))
        // 会话日志单独处理：按帧完整解压 → 修复缺签名/未闭合轮次 → 重新压回。
        if (rel === path.join('session.v4.jsonl.zstd')) {
          const read = readSessionText(file)
          if (!read.ok) {
            // 连解压都失败：原样写回，至少不丢数据
            fsCopyFile(file, out)
            log('warn', `work-deleter: 会话 ${item.sessionId} 无法解压，已原样写回（${read.error}）`)
            continue
          }
          const before = inspectSessionText(read.text)
          const fixed = repairSessionText(read.text)
          if (fixed.patched > 0) {
            writeSessionText(out, fixed.text)
            repairedSessions.push({
              sessionId: item.sessionId,
              patched: fixed.patched
            })
            log('info', `work-deleter: 会话 ${item.sessionId} 修复了 ${fixed.patched} 条缺签名消息，另有 ${before.openTurns.length} 个未闭合轮次`)
          } else {
            // 没东西要修：逐字节写回，保证与原备份完全一致
            fsCopyFile(file, out)
          }
          continue
        }
        fsCopyFile(file, out)
      }
      restoredSessions.push(item.sessionId)
    } catch (error) {
      failures.push({ what: '会话', target: item.destination, error: String(error && error.message ? error.message : error) })
    }
  }

  // 3) 登记：已有同路径登记就不重复加；否则补一条
  let registrationChanged = false
  if (plan.registration.action !== 'exists') {
    const doc = readRegistry(home)
    const now = new Date().toISOString()
    const sessionList = plan.record ? plan.record.sessionIds : plan.sessions.map((s) => s.sessionId)
    const id = plan.record && plan.record.id ? plan.record.id : cryptoRandomId()
    const title = (plan.record && plan.record.title) || path.basename(target)
    doc.tables.workspaces[id] = {
      path: target,
      title,
      sessionIds: sessionList,
      createdAt: (plan.record && plan.record.createdAt) || now,
      updatedAt: now
    }
    if (!Array.isArray(doc.global.workspaceIds)) doc.global.workspaceIds = Object.keys(doc.tables.workspaces)
    const order = doc.global.workspaceIds.filter((x) => x !== id)
    const backupOrder = readBackupOrder(dir)
    let inserted = false
    if (backupOrder.length) {
      const at = backupOrder.indexOf(plan.record ? plan.record.id : '')
      const after = at >= 0 ? backupOrder.slice(at + 1).find((x) => order.includes(x)) : undefined
      if (after !== undefined) {
        order.splice(order.indexOf(after), 0, id)
        inserted = true
      }
    }
    if (!inserted) order.push(id)
    doc.global.workspaceIds = order
    writeJsonAtomic(workspacesFile(home), doc)
    registrationChanged = true
  }

  return {
    ok: failures.length === 0,
    backupId,
    title: (plan.record && plan.record.title) || path.basename(target),
    target,
    filesWritten: written.files,
    filesSkipped: written.skipped,
    sessionsRestored: restoredSessions.length,
    sessionsSkipped: skippedSessions.length,
    sessionsRepaired: repairedSessions,
    registrationChanged,
    failures,
    backupDir: plan.backupDir
  }
}

function readBackupOrder (dir) {
  const doc = readJson(path.join(dir, 'workspace.json'), null)
  const ids = doc && doc.global && Array.isArray(doc.global.workspaceIds) ? doc.global.workspaceIds : []
  return ids.filter((x) => typeof x === 'string')
}

/** 批量恢复的预检：共用一份 inventory，避免每个备份各扫一遍。 */
function previewRestoreMany (home, ctx, backupIds) {
  const ids = Array.isArray(backupIds) ? backupIds.filter((x) => typeof x === 'string') : []
  if (!ids.length) throw new Error('没有选择备份')
  const plans = []
  for (const id of ids) {
    try {
      plans.push(buildRestorePlan(home, ctx, id))
    } catch (error) {
      plans.push({
        backupId: id,
        error: String(error && error.message ? error.message : error),
        canRestore: false,
        blockers: [String(error && error.message ? error.message : error)],
        warnings: [],
        sessions: [],
        registration: { action: 'none', reason: '' },
        willWriteFiles: 0,
        originalPath: '',
        target: ''
      })
    }
  }
  return { plans }
}

/**
 * 一次恢复多个备份：逐个执行，单个失败不影响其余。
 * 批量模式一律回原路径（改路径要一次一个来，避免「多选 + 手填路径」这种危险组合）。
 */
function restoreMany (home, ctx, backupIds) {
  const ids = Array.isArray(backupIds) ? backupIds.filter((x) => typeof x === 'string') : []
  if (!ids.length) throw new Error('没有选择备份')
  const results = []
  for (const id of ids) {
    let plan = null
    try {
      plan = buildRestorePlan(home, ctx, id)
    } catch (error) {
      results.push({
        ok: false,
        skipped: true,
        backupId: id,
        title: id,
        error: String(error && error.message ? error.message : error)
      })
      continue
    }
    if (plan.blockers.length > 0) {
      results.push({
        ok: false,
        skipped: true,
        backupId: id,
        title: (plan.record && plan.record.title) || id,
        error: plan.blockers.join('；')
      })
      continue
    }
    try {
      results.push(restoreBackup(home, ctx, id, {}))
    } catch (error) {
      results.push({
        ok: false,
        backupId: id,
        title: (plan.record && plan.record.title) || id,
        error: String(error && error.message ? error.message : error)
      })
    }
  }
  return {
    ok: results.every((r) => r.ok),
    total: results.length,
    restored: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok && !r.skipped).length,
    skipped: results.filter((r) => r.skipped).length,
    results
  }
}

function cryptoRandomId () {
  try {
    return globalThis.crypto?.randomUUID?.() || `ws-${Date.now()}-${Math.random().toString(16).slice(2)}`
  } catch {
    return `ws-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }
}

// ---------------------------------------------------------------------------
// 兜底清理：目录里残留的 Windows 占用
// ---------------------------------------------------------------------------

function runCleanupScript (target) {
  return new Promise((resolve) => {
    const script = path.join(HERE, 'cleanup.ps1')
    if (!isFile(script)) { resolve({ ok: false, error: 'cleanup.ps1 缺失' }); return }
    let child
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Target', target], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      resolve({ ok: false, error: String(error && error.message ? error.message : error) })
      return
    }
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += String(chunk) })
    child.stderr.on('data', (chunk) => { err += String(chunk) })
    const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } }, 60_000)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, error: String(error && error.message ? error.message : error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0 && !exists(target), code, out: out.trim(), error: err.trim() })
    })
  })
}

// ---------------------------------------------------------------------------
// 删除主流程
// ---------------------------------------------------------------------------

async function remove (home, ctx, workspaceId) {
  const plan = preview(home, ctx, workspaceId)
  return removePlanned(home, plan)
}

/**
 * 批量删除：一次清点、逐个执行，单个失败不影响其余（结果里逐条给出原因）。
 * @param {string[]} workspaceIds
 */
async function removeMany (home, ctx, workspaceIds) {
  const ids = Array.isArray(workspaceIds) ? workspaceIds.filter((x) => typeof x === 'string') : []
  if (!ids.length) throw new Error('没有选择工作')
  const { plans } = previewMany(home, ctx, ids)
  const results = []
  for (const plan of plans) {
    if (plan.blockers.length || !plan.canDelete) {
      results.push({
        ok: false,
        skipped: true,
        workspaceId: plan.workspace.id,
        title: plan.workspace.title,
        error: [...plan.blockers, plan.reason].filter(Boolean).join('；') || '无法安全删除'
      })
      continue
    }
    try {
      results.push(await removePlanned(home, plan))
    } catch (error) {
      results.push({
        ok: false,
        workspaceId: plan.workspace.id,
        title: plan.workspace.title,
        error: String(error && error.message ? error.message : error)
      })
    }
  }
  return {
    ok: results.every((r) => r.ok),
    total: results.length,
    deleted: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok && !r.skipped).length,
    skipped: results.filter((r) => r.skipped).length,
    results
  }
}

async function removePlanned (home, plan) {
  if (plan.blockers.length) {
    throw new Error(plan.blockers.join('\n'))
  }
  if (!plan.canDelete) {
    throw new Error(plan.reason || '这个工作无法安全删除')
  }

  const item = plan.workspace
  const workspaceId = item.id
  // 路径被护栏拒绝时，一个文件夹都不碰：只摘登记。
  const dirToRemove = plan.delete.dirWillDelete && item.dirExists ? item.path : ''
  const root = sessionsRoot(home)
  const sessionDirs = item.sessions
    .filter((s) => s.dir && isDir(s.dir))
    .filter((s) => inside(s.dir, root) && norm(s.dir) !== norm(root) && path.dirname(norm(s.dir)) !== norm(root))
    .map((s) => s.dir)

  // 1) 备份；备份失败就中止，绝不「先删了再说」
  let backupResult
  try {
    backupResult = backup(home, dirToRemove, sessionDirs)
  } catch (error) {
    throw new Error('备份失败，已中止删除：' + String(error && error.message ? error.message : error))
  }

  // 2) 摘掉登记（先摘登记：即使后面删文件失败，界面也不会再留一个坏路径）
  //    直接改 domain 的 JSON 文件也保持生效：registry 的提交是「先写顺序、再写表」，
  //    我们的删除与它语义一致（只是没有 pendingMutation 标记），启动自检不会因此报错。
  const doc = readRegistry(home)
  let registryChanged = false
  if (doc.tables.workspaces[workspaceId]) {
    delete doc.tables.workspaces[workspaceId]
    registryChanged = true
  }
  if (Array.isArray(doc.global.workspaceIds)) {
    const next = doc.global.workspaceIds.filter((id) => id !== workspaceId)
    if (next.length !== doc.global.workspaceIds.length) {
      doc.global.workspaceIds = next
      registryChanged = true
    }
  } else {
    // 旧格式没有顺序表：按当前登记表重建一份，并保证已经摘掉这一条。
    doc.global.workspaceIds = Object.keys(doc.tables.workspaces)
    registryChanged = true
  }
  if (doc.global.defaultWorkspaceId === workspaceId) {
    delete doc.global.defaultWorkspaceId
    registryChanged = true
  }
  const sessionSet = new Set(item.sessions.map((s) => s.sessionId))
  for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
    const list = Array.isArray(doc.global[key]) ? doc.global[key] : []
    const next = list.filter((id) => !sessionSet.has(id))
    if (next.length !== list.length) {
      doc.global[key] = next
      registryChanged = true
    }
  }
  if (doc.global.pendingMutation && doc.global.pendingMutation.workspaceId === workspaceId) {
    delete doc.global.pendingMutation
    registryChanged = true
  }
  if (registryChanged) writeJsonAtomic(workspacesFile(home), doc)

  // 3) 删工作目录
  const failures = []
  let dirRemoved = !dirToRemove
  if (dirToRemove) {
    try {
      fsRm(dirToRemove, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    } catch (error) {
      failures.push({ what: '工作目录', target: dirToRemove, error: String(error && error.message ? error.message : error) })
    }
    if (exists(dirToRemove) && process.platform === 'win32') {
      const cleaned = await runCleanupScript(dirToRemove)
      if (!cleaned.ok) {
        failures.push({ what: '工作目录', target: dirToRemove, error: cleaned.error || '清理脚本未能删除（文件仍被占用）' })
      }
    }
    dirRemoved = !exists(dirToRemove)
  }

  // 4) 删会话目录（每个会话一个文件夹）
  const sessionsRemoved = []
  for (const sd of sessionDirs) {
    try {
      fsRm(sd, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    } catch (error) {
      failures.push({ what: '会话目录', target: sd, error: String(error && error.message ? error.message : error) })
    }
    if (exists(sd) && process.platform === 'win32') {
      const cleaned = await runCleanupScript(sd)
      if (!cleaned.ok) failures.push({ what: '会话目录', target: sd, error: cleaned.error || '清理脚本未能删除' })
    }
    if (!exists(sd)) sessionsRemoved.push(sd)
  }
  // 项目键目录空了就顺手删掉（里面有别的会话时留着）
  if (item.projectDir && isDir(item.projectDir) && countEntries(item.projectDir) === 0) {
    try { fsRm(item.projectDir, { recursive: true, force: true }) } catch { /* 留着也无害 */ }
  }
  // 会话投影缓存（可重建）：只删对应会话的条目
  for (const id of item.sessions.map((s) => s.sessionId)) {
    const cache = path.join(projCacheRoot(home), `${id}.json`)
    if (isFile(cache)) { try { fsRm(cache, { force: true }) } catch { /* 忽略 */ } }
  }

  return {
    ok: failures.length === 0,
    workspaceId,
    title: item.title,
    path: item.path,
    dirRemoved,
    dirRemaining: Boolean(dirToRemove && exists(dirToRemove)),
    sessionsRemoved: sessionsRemoved.length,
    sessionsTotal: sessionDirs.length,
    registryChanged,
    backupDir: backupResult.dir,
    failures
  }
}

// ---------------------------------------------------------------------------
// 工具分发
// ---------------------------------------------------------------------------

async function handleTool (ctx, home, tool, payload) {
  const p = payload || {}
  if (tool === 'list') {
    const inventory = collectInventory(home, ctx)
    return {
      home,
      backupDir: backupRoot(home),
      workspaces: inventory.items.map((it) => ({
        id: it.id,
        title: it.title,
        path: it.path,
        dirExists: it.dirExists,
        sessionCount: it.sessionCount,
        liveSessions: it.liveSessions,
        bytes: it.bytes + it.sessions.reduce((sum, s) => sum + s.bytes, 0),
        schedules: it.schedules.length,
        activeSchedules: it.schedules.filter((s) => s.status === 'active').length,
        isSelf: it.isSelf
      }))
    }
  }
  if (tool === 'preview') {
    if (!p.workspaceId) throw new Error('缺少 workspaceId')
    return preview(home, ctx, String(p.workspaceId))
  }
  if (tool === 'previewMany') {
    if (!Array.isArray(p.workspaceIds) || !p.workspaceIds.length) throw new Error('缺少 workspaceIds')
    return previewMany(home, ctx, p.workspaceIds.map(String))
  }
  if (tool === 'remove') {
    if (!p.workspaceId) throw new Error('缺少 workspaceId')
    if (p.confirm !== true) throw new Error('删除需要确认（confirm: true）')
    return remove(home, ctx, String(p.workspaceId))
  }
  if (tool === 'removeMany') {
    if (!Array.isArray(p.workspaceIds) || !p.workspaceIds.length) throw new Error('缺少 workspaceIds')
    if (p.confirm !== true) throw new Error('删除需要确认（confirm: true）')
    return removeMany(home, ctx, p.workspaceIds.map(String))
  }
  if (tool === 'listBackups') {
    return listBackups(home)
  }
  if (tool === 'previewRestore') {
    if (!p.backupId) throw new Error('缺少 backupId')
    return buildRestorePlan(home, ctx, String(p.backupId), p.targetPath)
  }
  if (tool === 'previewRestoreMany') {
    if (!Array.isArray(p.backupIds) || !p.backupIds.length) throw new Error('缺少 backupIds')
    return previewRestoreMany(home, ctx, p.backupIds.map(String))
  }
  if (tool === 'restoreMany') {
    if (!Array.isArray(p.backupIds) || !p.backupIds.length) throw new Error('缺少 backupIds')
    if (p.confirm !== true) throw new Error('恢复需要确认（confirm: true）')
    return restoreMany(home, ctx, p.backupIds.map(String))
  }
  if (tool === 'restore') {
    if (!p.backupId) throw new Error('缺少 backupId')
    if (p.confirm !== true) throw new Error('恢复需要确认（confirm: true）')
    return restoreBackup(home, ctx, String(p.backupId), {
      targetPath: p.targetPath,
      merge: p.merge === true
    })
  }

  // ---- 会话级 ----
  if (tool === 'listSessions') {
    return listSessions(home, ctx)
  }
  if (tool === 'removeSessions') {
    if (!Array.isArray(p.sessionIds) || !p.sessionIds.length) throw new Error('缺少 sessionIds')
    if (p.confirm !== true) throw new Error('删除需要确认（confirm: true）')
    return removeSessions(home, ctx, p.sessionIds.map(String))
  }
  if (tool === 'listSessionBackups') {
    return listSessionBackups(home)
  }
  if (tool === 'restoreSessionBackups') {
    if (!Array.isArray(p.backupIds) || !p.backupIds.length) throw new Error('缺少 backupIds')
    if (p.confirm !== true) throw new Error('恢复需要确认（confirm: true）')
    return restoreSessionBackups(home, ctx, p.backupIds.map(String), { merge: p.merge === true })
  }
  throw new Error(`未知操作：${tool}`)
}

// ---------------------------------------------------------------------------
// HTTP 路由
// ---------------------------------------------------------------------------

function readBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1_000_000) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson (res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

function isLoopbackAddress (address) {
  const a = String(address || '')
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

function makeRoute (ctx, home) {
  return async (req, res) => {
    try {
      if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: '只接受本机请求' })
        return
      }
      if (req.method === 'OPTIONS') {
        res.statusCode = 204
        res.end()
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '只接受 POST' })
        return
      }
      let args
      try {
        args = JSON.parse((await readBody(req)) || '{}')
      } catch {
        sendJson(res, 400, { ok: false, error: '请求不是合法 JSON' })
        return
      }
      const data = await handleTool(ctx, home, String(args.tool || ''), args.payload || {})
      sendJson(res, 200, { ok: true, data })
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      log('warn', `work-deleter: ${req.method} ${ROUTE} failed: ${message}`)
      sendJson(res, 200, { ok: false, error: message })
    }
  }
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export function apply (ctx) {
  const home = dshHome()
  globalThis.__dshWorkDeleterLogger = ctx.logger

  // 与「迁移」插件同款：命令桥，Pages / file: 情形下 Client 的退路。
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.get('commands').register({
      name: 'workdel-bridge',
      description: 'internal: work deleter UI bridge',
      hidden: true,
      recordInput: false,
      handler: async (invocation) => {
        let args
        try {
          args = JSON.parse(String(invocation.rawInput || '').trim() || '{}')
        } catch {
          return { kind: 'error', text: JSON.stringify({ ok: false, error: '参数不是合法 JSON' }) }
        }
        let payload
        try {
          const data = await handleTool(ctx, home, String(args.tool || ''), args.payload || {})
          payload = { ok: true, data }
        } catch (error) {
          payload = { ok: false, error: error && error.message ? error.message : String(error) }
        }
        return { kind: 'success', text: JSON.stringify(payload) }
      }
    }), 'work-deleter: bridge command')
  })

  // 主通道：同源 HTTP（只监听 Host 已绑定的本机地址）。
  ctx.inject(['webServer'], (scope) => {
    scope.effect(
      () => scope.get('webServer').register({ kind: 'exact', path: ROUTE, handler: makeRoute(ctx, home) }),
      'work-deleter: route'
    )
  })

  ctx.effect(() => {
    ctx.logger?.info?.('dsh-work-deleter ready; home=%s', home)
    return () => { delete globalThis.__dshWorkDeleterLogger }
  }, 'work-deleter: mount')
}
