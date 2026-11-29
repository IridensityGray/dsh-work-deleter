import fs from 'node:fs'
import path from 'node:path'

process.env.DSH_HOME = 'C:\\Users\\BDJC_\\.dsh'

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
// 原始调用：不抛异常，方便看 ok:false
const raw = async (tool, payload) => {
  const r = await bridge.handler({ rawInput: JSON.stringify({ tool, payload }) })
  return JSON.parse(r.text)
}
// 严格调用：ok:false 直接抛（和真实客户端行为一致）
const call = async (tool, payload) => {
  const j = await raw(tool, payload)
  if (!j.ok) throw new Error(j.error)
  return j.data
}

const out = []
const list = await call('list', {})
out.push('工作数=' + list.workspaces.length)
const self = list.workspaces.filter((w) => w.isSelf)
out.push('标记为插件自身的：' + (self.length ? self.map((w) => `${w.title} -> ${w.path}`).join(' | ') : '（无）'))
let selfRefused = 0
for (const w of self) {
  const pv = await call('preview', { workspaceId: w.id })
  out.push('  preview.canDelete=' + (pv.data ? pv.data.canDelete : pv.canDelete) + '   reason=' + (pv.reason || pv.data.reason))
  try {
    await call('remove', { workspaceId: w.id, confirm: true })
    out.push('  remove 尝试=!!! 竟然允许了（危险）')
  } catch (e) {
    selfRefused += 1
    out.push('  remove 尝试=已拒绝：' + e.message)
  }
}
out.push(`拒绝数=${selfRefused}/${self.length}`)
out.push('插件 index.js 仍在：' + fs.existsSync('D:\\Harness Record\\0_Harness Tools Work\\20261124_工作删除工具\\index.js'))

const backups = await call('listBackups', {})
out.push('备份数=' + backups.backups.length)
if (backups.backups.length > 1) {
  const ids = backups.backups.map((b) => b.id)
  const pm = await call('previewRestoreMany', { backupIds: ids })
  out.push('批量预检 plans=' + pm.plans.length)
  out.push('  可恢复=' + pm.plans.filter((p) => p.canRestore).length)
  out.push('  被拦=' + pm.plans.filter((p) => !p.canRestore).length)
  for (const p of pm.plans.filter((x) => !x.canRestore)) {
    out.push('    ' + p.backupId + ' (' + (p.originalPath || '') + ') : ' + JSON.stringify(p.blockers))
  }
}
fs.writeFileSync(path.join(process.argv[2], 'real-guard.txt'), out.join('\n'), 'utf8')
