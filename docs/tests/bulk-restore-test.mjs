// 批量恢复 + 「插件不能删自己」护栏测试
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN = 'file:///D:/Harness%20Record/0_Harness%20Tools%20Work/20261124_%E5%B7%A5%E4%BD%9C%E5%88%A0%E9%99%A4%E5%B7%A5%E5%85%B7/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dswd-bulkrestore-'))
const home = path.join(root, 'home')
const dsh = path.join(home, '.dsh')
const work = path.join(home, 'Harness Record', '0_Work')

function key (cwd) {
  let r = ''
  let s = false
  for (let i = 0; i < cwd.length; i++) {
    const c = cwd[i]
    if (c === '/' || c === '\\' || c === ':') { if (!s) r += '-'; s = true }
    else if (c !== '~' && /^[A-Za-z0-9._-]$/.test(c)) { r += c; s = false }
    else { r += '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0'); s = false }
  }
  return `--${(r.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}
function mk (p, content = 'x') {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}

const names = ['20261201_甲', '20261202_乙', '20261203_丙']
const dirs = names.map((n) => path.join(work, n))
dirs.forEach((d, i) => {
  mk(path.join(d, 'f.txt'), 'content-' + i)
  mk(path.join(d, 'sub', 'g.txt'), 'g' + i)
  mk(path.join(dsh, 'sessions', key(d), `session-br-${i}`, 'session.v4.jsonl.zstd'), 'log' + i)
})

const ids = ['w1', 'w2', 'w3']
mk(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: ids, archivedSessionIds: [], pinnedSessionIds: [] },
  tables: {
    workspaces: {
      w1: { path: dirs[0], title: names[0], sessionIds: ['session-br-0'], createdAt: 'x', updatedAt: 'x' },
      w2: { path: dirs[1], title: names[1], sessionIds: ['session-br-1'], createdAt: 'x', updatedAt: 'x' },
      w3: { path: dirs[2], title: names[2], sessionIds: ['session-br-2'], createdAt: 'x', updatedAt: 'x' }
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
    const s = {
      commands: { register (d) { handlers.push(d); return () => {} } },
      webServer: { register () { return () => {} } }
    }
    fn({ effect (f) { return f() }, get (n) { return s[n] } })
  }
}
const mod = await import(PLUGIN)
mod.apply(ctx)
const bridge = handlers.find((x) => x.name === 'workdel-bridge')
const call = async (tool, payload) => {
  const r = await bridge.handler({ rawInput: JSON.stringify({ tool, payload }) })
  const j = JSON.parse(r.text)
  if (!j.ok) throw new Error(j.error)
  return j.data
}

const out = []
const ck = (n, c, e) => out.push(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  <<< ' + JSON.stringify(e)}`)

// ---- 1) 全删三个（走批量）
const del = await call('removeMany', { workspaceIds: ids, confirm: true })
ck('批量删除 3 个', del.deleted === 3, del)
ck('三个目录都没了', dirs.every((d) => !fs.existsSync(d)))

// ---- 2) 备份列表应有 3 个
const listed = await call('listBackups', {})
ck('备份 3 个', listed.backups.length === 3, listed.backups.length)
const backupIds = listed.backups.map((b) => b.id).sort()

// ---- 3) 批量预检
const pv = await call('previewRestoreMany', { backupIds })
ck('批量预检 3 个 plan', pv.plans.length === 3, pv.plans.length)
ck('三个都可恢复', pv.plans.every((p) => p.canRestore && !p.error), pv.plans.map((p) => [p.canRestore, p.error]))
ck('每个都有原路径', pv.plans.every((p) => dirs.includes(p.originalPath)), pv.plans.map((p) => p.originalPath))

// ---- 4) 批量恢复
const rs = await call('restoreMany', { backupIds, confirm: true })
ck('批量恢复 ok', rs.ok === true, rs)
ck('恢复了 3 个', rs.restored === 3, rs)
ck('三个目录回来了', dirs.every((d) => fs.existsSync(path.join(d, 'f.txt'))))
ck('嵌套结构回来了', dirs.every((d) => fs.existsSync(path.join(d, 'sub', 'g.txt'))))
ck('会话都回来了', dirs.every((d, i) => fs.existsSync(path.join(dsh, 'sessions', key(d), `session-br-${i}`))))
ck('文件内容正确', fs.readFileSync(path.join(dirs[1], 'f.txt'), 'utf8') === 'content-1')

const doc = JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8'))
ck('三条登记都补回', ['w1', 'w2', 'w3'].every((id) => doc.tables.workspaces[id]), Object.keys(doc.tables.workspaces))
ck('顺序也回来了', doc.global.workspaceIds.length === 3, doc.global.workspaceIds)

// ---- 5) 二次批量恢复（幂等）
const rs2 = await call('restoreMany', { backupIds, confirm: true })
ck('二次批量恢复 ok', rs2.ok === true, rs2)
ck('二次不重复写文件', rs2.results.every((r) => (r.filesWritten || 0) === 0), rs2.results.map((r) => r.filesWritten))
ck('二次不重复登记', rs2.results.every((r) => r.registrationChanged === false), rs2.results.map((r) => r.registrationChanged))

// ---- 6) 混合：一个正常 + 一个坏 id
const mixed = await call('restoreMany', { backupIds: [backupIds[0], 'backup-不存在'], confirm: true })
ck('混合批次 total=2', mixed.total === 2, mixed)
ck('好的成功 1', mixed.restored === 1, mixed)
ck('坏的跳过 1', mixed.skipped === 1, mixed)

// ---- 7) 护栏：插件自身目录不可删
const selfDir = 'D:\\Harness Record\\0_Harness Tools Work\\20261124_工作删除工具'
mk(path.join(dsh, 'storages', 'guard.json'), '{}')
const docNow = JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8'))
docNow.tables.workspaces['w-self'] = { path: selfDir, title: '插件自己', sessionIds: [], createdAt: 'x', updatedAt: 'x' }
docNow.global.workspaceIds.push('w-self')
fs.writeFileSync(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify(docNow, null, 2))

const pvSelf = await call('preview', { workspaceId: 'w-self' })
ck('插件自身目录被标记为不可删', pvSelf.canDelete === false, pvSelf.reason)
ck('理由说明了是插件目录', /插件/.test(pvSelf.reason), pvSelf.reason)
let selfErr = null
try { await call('remove', { workspaceId: 'w-self', confirm: true }) } catch (e) { selfErr = e.message }
ck('插件自身目录删不掉', typeof selfErr === 'string' && /插件/.test(selfErr), selfErr)
ck('插件目录文件还在', fs.existsSync(path.join(selfDir, 'index.js')), selfDir)

const list = await call('list', {})
const selfRow = list.workspaces.find((w) => w.id === 'w-self')
ck('列表里标了 isSelf', selfRow && selfRow.isSelf === true, selfRow)

fs.writeFileSync(path.join(process.argv[2], 'bulk-restore-result.txt'), out.join('\n') + `\nroot=${root}\n`, 'utf8')
