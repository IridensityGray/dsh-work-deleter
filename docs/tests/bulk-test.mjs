// 多选批量删除测试：伪造 DSH home，选中多个工作，走 previewMany + removeMany。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN = 'file:///D:/Harness%20Record/0_Harness%20Tools%20Work/20261124_%E5%B7%A5%E4%BD%9C%E5%88%A0%E9%99%A4%E5%B7%A5%E5%85%B7/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dswd-bulk-'))
const home = path.join(root, 'home')
const dsh = path.join(home, '.dsh')
const work = path.join(home, 'Harness Record', '0_Work')

function key (cwd) {
  let readable = ''
  let sep = false
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i]
    if (ch === '/' || ch === '\\' || ch === ':') { if (!sep) readable += '-'; sep = true }
    else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) { readable += ch; sep = false }
    else { readable += '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0'); sep = false }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function mk (p, content = 'x') {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}

const names = ['20261201_甲', '20261202_乙', '20261203_丙', '20261204_丁']
const works = names.map((n) => path.join(work, n))
works.forEach((w, i) => mk(path.join(w, 'f.txt'), 'content-' + i))
// 容器目录：它自己登记为工作，下面还登记着另一个工作 → 必须被拦
const container = path.join(work, '20261209_容器')
const inside = path.join(container, '容器里的子工作')
mk(path.join(container, 'c.txt'), 'c')
mk(path.join(inside, 'i.txt'), 'i')

const ids = ['w-a', 'w-b', 'w-c', 'w-d']
for (let i = 0; i < works.length; i++) {
  mk(path.join(dsh, 'sessions', key(works[i]), `session-bulk-${i}`, 'session.v4.jsonl.zstd'), 'log')
}
mk(path.join(dsh, 'sessions', key(container), 'session-bulk-c', 'session.v4.jsonl.zstd'), 'log')
mk(path.join(dsh, 'sessions', key(inside), 'session-bulk-i', 'session.v4.jsonl.zstd'), 'log')
const withContainer = ['w-a', 'w-b', 'w-c', 'w-d', 'w-container', 'w-inside']

mk(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: withContainer, archivedSessionIds: [], pinnedSessionIds: [] },
  tables: {
    workspaces: {
      'w-a': { path: works[0], title: names[0], sessionIds: ['session-bulk-0'], createdAt: 'x', updatedAt: 'x' },
      'w-b': { path: works[1], title: names[1], sessionIds: ['session-bulk-1'], createdAt: 'x', updatedAt: 'x' },
      'w-c': { path: works[2], title: names[2], sessionIds: ['session-bulk-2'], createdAt: 'x', updatedAt: 'x' },
      'w-d': { path: works[3], title: names[3], sessionIds: ['session-bulk-3'], createdAt: 'x', updatedAt: 'x' },
      'w-container': { path: container, title: '20261209_容器', sessionIds: ['session-bulk-c'], createdAt: 'x', updatedAt: 'x' },
      'w-inside': { path: inside, title: '容器里的子工作', sessionIds: ['session-bulk-i'], createdAt: 'x', updatedAt: 'x' }
    }
  }
}, null, 2))

process.env.DSH_HOME = dsh
process.env.USERPROFILE = home

const handlers = []
const ctx = {
  logger: { info () {}, warn () {} },
  get () { return undefined },
  effect () { return () => {} },
  inject (_n, fn) {
    const services = {
      commands: { register (d) { handlers.push(d); return () => {} } },
      webServer: { register () { return () => {} } }
    }
    fn({ effect (f) { return f() }, get (n) { return services[n] } })
  }
}
const mod = await import(PLUGIN)
mod.apply(ctx)
const bridge = handlers.find((x) => x.name === 'workdel-bridge')
const call = async (tool, payload) => {
  const res = await bridge.handler({ rawInput: JSON.stringify({ tool, payload }) })
  const parsed = JSON.parse(res.text)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.data
}

const log = []
const check = (name, cond, extra) => {
  log.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  <<< ' + JSON.stringify(extra)}`)
  return cond
}

// --- list
const list = await call('list', {})
check('list 有 6 个', list.workspaces.length === 6, list.workspaces.map((w) => w.id))

// --- previewMany：多选 4 个
const pv = await call('previewMany', { workspaceIds: ['w-a', 'w-b', 'w-c', 'w-d'] })
check('previewMany 返回 4 个 plan', pv.plans.length === 4, pv.plans.length)
check('都不被拦', pv.plans.every((p) => p.canDelete && p.blockers.length === 0),
  pv.plans.map((p) => [p.workspace.id, p.canDelete, p.blockers]))
check('每个 plan 有自己的会话目录', pv.plans.every((p) => p.delete.sessionDirs.length === 1),
  pv.plans.map((p) => p.delete.sessionDirs))
const totalBytes = pv.plans.reduce((s, p) => s + p.totals.bytes, 0)
check('合计体积 > 0', totalBytes > 0, totalBytes)

// --- 容器被拦
const pvC = await call('previewMany', { workspaceIds: ['w-container'] })
check('容器目录被拦（下面还有别的工作）',
  pvC.plans[0].blockers.length >= 1, pvC.plans[0].blockers)

// --- 混合：3 个能删 + 1 个被拦
const mixed = await call('removeMany', { workspaceIds: ['w-a', 'w-b', 'w-container', 'w-c'], confirm: true })
check('混合批次 total=4', mixed.total === 4, mixed)
check('删除 3 个', mixed.deleted === 3, mixed)
check('跳过 1 个', mixed.skipped === 1, mixed)
check('整体 ok=false（有跳过）', mixed.ok === false, mixed.ok)
check('被跳过的就是容器', mixed.results.find((r) => r.skipped).workspaceId === 'w-container',
  mixed.results.map((r) => [r.workspaceId, r.skipped, r.ok]))

// --- 磁盘效果
check('甲目录已删', !fs.existsSync(works[0]))
check('乙目录已删', !fs.existsSync(works[1]))
check('丙目录已删', !fs.existsSync(works[2]))
check('丁目录还在', fs.existsSync(path.join(works[3], 'f.txt')))
check('容器目录还在', fs.existsSync(path.join(container, 'c.txt')))
check('甲的会话目录已删', !fs.existsSync(path.join(dsh, 'sessions', key(works[0]), 'session-bulk-0')))
check('丙的会话目录已删', !fs.existsSync(path.join(dsh, 'sessions', key(works[2]), 'session-bulk-2')))

const after = JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8'))
check('登记只剩 丁 + 容器 + 子工作', Object.keys(after.tables.workspaces).sort().join(',') === 'w-container,w-d,w-inside',
  Object.keys(after.tables.workspaces))
check('顺序同步', after.global.workspaceIds.sort().join(',') === 'w-container,w-d,w-inside', after.global.workspaceIds)

// --- 每个成功项都有自己的备份目录
const backups = mixed.results.filter((r) => r.ok).map((r) => r.backupDir)
check('每个成功项都有备份目录', backups.length === 3 && backups.every((b) => fs.existsSync(b)), backups)
check('备份互不相同', new Set(backups).size === 3)

// --- 没确认就批量删
let noConfirm = null
try { await call('removeMany', { workspaceIds: ['w-d'] }) } catch (e) { noConfirm = e.message }
check('批量缺 confirm 被拒', typeof noConfirm === 'string' && /确认/.test(noConfirm), noConfirm)

// --- 空 ids
let empty = null
try { await call('previewMany', { workspaceIds: [] }) } catch (e) { empty = e.message }
check('空 ids 被拒', typeof empty === 'string', empty)

fs.writeFileSync(path.join(process.cwd(), 'bulk-result.txt'), log.join('\n') + `\nroot=${root}\n`, 'utf8')
process.exitCode = log.some((l) => l.startsWith('FAIL')) ? 1 : 0
