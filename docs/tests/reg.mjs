import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dswd-reg-'))
const home = path.join(root, 'home')
const dsh = path.join(home, '.dsh')
const work = path.join(home, 'Harness Record', '0_Work')
const doomed = path.join(work, 'A')
const keeper = path.join(work, 'B')
fs.mkdirSync(path.join(doomed, 'src'), { recursive: true })
fs.writeFileSync(path.join(doomed, 'src', 'm.js'), 'x')
fs.mkdirSync(keeper, { recursive: true })
fs.writeFileSync(path.join(keeper, 'k.txt'), 'k')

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

fs.mkdirSync(path.join(dsh, 'sessions', key(doomed), 's1'), { recursive: true })
fs.writeFileSync(path.join(dsh, 'sessions', key(doomed), 's1', 'session.v4.jsonl.zstd'), 'log')
fs.mkdirSync(path.join(dsh, 'storages'), { recursive: true })
fs.writeFileSync(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: ['a', 'b'], archivedSessionIds: ['s1'], pinnedSessionIds: ['s1'] },
  tables: {
    workspaces: {
      a: { path: doomed, title: 'A', sessionIds: ['s1'], createdAt: 'x', updatedAt: 'x' },
      b: { path: keeper, title: 'B', sessionIds: [], createdAt: 'x', updatedAt: 'x' }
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
const mod = await import('file:///D:/Harness%20Record/0_Harness%20Tools%20Work/20261124_%E5%B7%A5%E4%BD%9C%E5%88%A0%E9%99%A4%E5%B7%A5%E5%85%B7/index.js')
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

const l = await call('list', {})
ck('list 2 个', l.workspaces.length === 2, l.workspaces.length)
const pv = await call('preview', { workspaceId: 'a' })
ck('单删 preview 可用', pv.canDelete === true, pv)
const r = await call('remove', { workspaceId: 'a', confirm: true })
ck('单删成功', r.ok === true, r)
ck('目录已删', !fs.existsSync(doomed))
const after = JSON.parse(fs.readFileSync(path.join(dsh, 'storages', 'workspace.json'), 'utf8'))
ck('归档标记已清', !after.global.archivedSessionIds.includes('s1'), after.global.archivedSessionIds)
ck('置顶标记已清', !after.global.pinnedSessionIds.includes('s1'), after.global.pinnedSessionIds)
ck('保留的还在', fs.existsSync(path.join(keeper, 'k.txt')))
ck('备份含源码', fs.existsSync(path.join(r.backupDir, 'workdir', 'src', 'm.js')))
ck('备份含会话', fs.existsSync(path.join(r.backupDir, 'sessions', 's1', 'session.v4.jsonl.zstd')))
let rej = null
try { await call('remove', { workspaceId: 'b' }) } catch (e) { rej = e.message }
ck('缺 confirm 被拒', typeof rej === 'string', rej)

const target = path.join(process.argv[2], 'reg-result.txt')
fs.writeFileSync(target, out.join('\n'), 'utf8')
