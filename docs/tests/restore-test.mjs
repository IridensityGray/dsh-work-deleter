// 恢复流程测试：先用删除生成备份，再从备份恢复，校验目录树/会话/登记都回来了。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN = 'file:///D:/Harness%20Record/0_Harness%20Tools%20Work/20261124_%E5%B7%A5%E4%BD%9C%E5%88%A0%E9%99%A4%E5%B7%A5%E5%85%B7/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dswd-restore-'))
const home = path.join(root, 'home')
const dsh = path.join(home, '.dsh')
const work = path.join(home, 'Harness Record', '0_Work')
const target = path.join(work, '20261205_要恢复的工作')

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

// 一个有结构的目录树
mk(path.join(target, 'README.md'), '# 恢复测试')
mk(path.join(target, 'src', 'main.js'), 'console.log(1)')
mk(path.join(target, 'data', 'nested', 'deep.json'), '{"a":1}')
mk(path.join(target, 'docs', '说明.md'), '中文内容')

mk(path.join(dsh, 'sessions', key(target), 'session-r1', 'session.v4.jsonl.zstd'), 'log-1')
mk(path.join(dsh, 'sessions', key(target), 'session-r2', 'session.v4.jsonl.zstd'), 'log-2')
mk(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: ['w-before', 'w-restore', 'w-after'], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: {
    workspaces: {
      'w-before': { path: path.join(work, 'A_前'), title: 'A_前', sessionIds: [], createdAt: 'x', updatedAt: 'x' },
      'w-restore': { path: target, title: '20261205_要恢复的工作', sessionIds: ['session-r1', 'session-r2'], createdAt: 'x', updatedAt: 'x' },
      'w-after': { path: path.join(work, 'B_后'), title: 'B_后', sessionIds: [], createdAt: 'x', updatedAt: 'x' }
    }
  }
}, null, 2))
fs.mkdirSync(path.join(work, 'A_前'), { recursive: true })
fs.mkdirSync(path.join(work, 'B_后'), { recursive: true })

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

// ---- 1) 删掉它，生成备份
const del = await call('remove', { workspaceId: 'w-restore', confirm: true })
ck('删除成功', del.ok === true, del)
ck('目录已删除', !fs.existsSync(target))
const backupId = path.basename(del.backupDir)
ck('备份目录名合法', /^backup-/.test(backupId), backupId)

// ---- 2) 列备份
const listed = await call('listBackups', {})
ck('备份列表有 1 个', listed.backups.length === 1, listed.backups.length)
const b = listed.backups[0]
ck('备份记录了原路径', b.workDir === target, b.workDir)
ck('备份记录了 2 个会话', b.sessions === 2, b.sessions)
ck('备份记录了 4 个文件', b.workFiles === 4, b.workFiles)
ck('备份能找回登记记录', b.hasRecord === true, b.hasRecord)
ck('备份显示了标题', b.title === '20261205_要恢复的工作', b.title)

// ---- 3) 预览恢复
const pv = await call('previewRestore', { backupId })
ck('预览可恢复', pv.canRestore === true, pv.blockers)
ck('预览目标=原路径', pv.target === target, pv.target)
ck('预览目标不存在', pv.targetExists === false, pv.targetExists)
ck('预览登记动作为 create', pv.registration.action === 'create', pv.registration)
ck('预览会话 2 个', pv.sessions.length === 2, pv.sessions.length)
ck('预览会话目标都已不存在', pv.sessions.every((s) => !s.destinationExists), pv.sessions)

// ---- 4) 执行恢复
const rs = await call('restore', { backupId, confirm: true })
ck('恢复 ok', rs.ok === true, rs)
ck('写回 4 个文件', rs.filesWritten === 4, rs)
ck('恢复 2 个会话', rs.sessionsRestored === 2, rs)
ck('补回登记', rs.registrationChanged === true, rs)

// ---- 5) 校验目录结构完整回来
ck('README 回来', fs.existsSync(path.join(target, 'README.md')))
ck('嵌套目录回来', fs.existsSync(path.join(target, 'data', 'nested', 'deep.json')))
ck('中文文件名回来', fs.existsSync(path.join(target, 'docs', '说明.md')))
ck('文件内容一致', fs.readFileSync(path.join(target, 'src', 'main.js'), 'utf8') === 'console.log(1)')
ck('会话日志回来', fs.existsSync(path.join(dsh, 'sessions', key(target), 'session-r1', 'session.v4.jsonl.zstd')))

// ---- 6) 校验登记
const doc = JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8'))
const rec = Object.entries(doc.tables.workspaces).find(([, r]) => r.path === target)
ck('登记已补回', Boolean(rec), Object.keys(doc.tables.workspaces))
ck('登记标题正确', rec && rec[1].title === '20261205_要恢复的工作', rec && rec[1].title)
ck('登记会话归属正确', rec && rec[1].sessionIds.length === 2, rec && rec[1].sessionIds)
ck('顺序插回原位', doc.global.workspaceIds.indexOf(rec[0]) === 1, doc.global.workspaceIds)

// ---- 7) 重复恢复：不应重复写、不应重复登记
const again = await call('restore', { backupId, confirm: true })
ck('二次恢复不报错', again.ok === true, again)
ck('二次恢复跳过已存在文件', again.filesSkipped === 4, again)
ck('二次恢复不重复登记', again.registrationChanged === false, again)
ck('仍然只有一条登记', Object.values(doc.tables.workspaces).filter((r) => r.path === target).length === 1)

// ---- 8) 恢复到别处
const alt = path.join(work, '20261205_换位置')
const pvAlt = await call('previewRestore', { backupId, targetPath: alt })
ck('换路径预览 ok', pvAlt.canRestore === true, pvAlt.blockers)
ck('换路径标记为已改位置', pvAlt.targetChanged === true, pvAlt.targetChanged)
const rsAlt = await call('restore', { backupId, targetPath: alt, confirm: true })
ck('换路径恢复 ok', rsAlt.ok === true, rsAlt)
ck('新位置有文件', fs.existsSync(path.join(alt, 'data', 'nested', 'deep.json')))
ck('新位置的会话按新路径归档', fs.existsSync(path.join(dsh, 'sessions', key(alt), 'session-r1')))
const doc2 = JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8'))
ck('新位置也登记了', Object.values(doc2.tables.workspaces).some((r) => r.path === alt))

// ---- 9) 护栏
const pvOut = await call('previewRestore', { backupId, targetPath: 'C:\\Windows\\Temp\\dswd-x' })
ck('越界恢复被标记不可恢复', pvOut.canRestore === false, pvOut.blockers)
let bad = null
try { await call('restore', { backupId, targetPath: 'C:\\Windows\\Temp\\dswd-x', confirm: true }) } catch (e) { bad = e.message }
ck('越界恢复执行被拒', typeof bad === 'string', bad)
let traversal = null
try { await call('restore', { backupId: '../etc', confirm: true }) } catch (e) { traversal = e.message }
ck('路径穿越被拒', typeof traversal === 'string' && /不合法/.test(traversal), traversal)
let noConfirm = null
try { await call('restore', { backupId }) } catch (e) { noConfirm = e.message }
ck('缺 confirm 被拒', typeof noConfirm === 'string' && /确认/.test(noConfirm), noConfirm)
let ghost = null
try { await call('previewRestore', { backupId: 'backup-不存在' }) } catch (e) { ghost = e.message }
ck('不存在的备份被拒', typeof ghost === 'string', ghost)

fs.writeFileSync(path.join(process.argv[2], 'restore-result.txt'), out.join('\n') + `\nroot=${root}\n`, 'utf8')
