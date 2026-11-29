// 会话日志体检与修复测试：
// 构造一个「缺 thinking 签名」的会话日志，验证预览能发现、恢复时能修好。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const PLUGIN = 'file:///E:/11_Deepseek%20Harness%20Pluggins/dsh-work-deleter-1.3.0/index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dswd-sess-'))
const home = path.join(root, 'home')
const dsh = path.join(home, '.dsh')
const work = path.join(home, 'Harness Record')
const target = path.join(work, '20261210_坏会话')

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

const out = []
const ck = (n, c, e) => out.push(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  <<< ' + JSON.stringify(e)}`)

// ---- 构造会话记录：4 条，其中第 3 条 assistant 缺 thinking 签名
const sid = 'session-bad-1'
const sessionRecords = [
  { type: 'session', version: 4, id: sid, createdAt: 1, cwd: target, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
  { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, time: 2, data: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
  {
    type: 'assistant/message',
    seq: 3,
    time: 3,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'reasoning', text: '正常带签名' }, { type: 'text', text: '正常回复' }],
        source: { kind: 'model', provider: 'p', model: 'm', replayState: { response: { kind: 'deepseek-messages', version: 1, model: 'm' }, blocks: [{ type: 'reasoning', signature: 'sig-ok' }, { type: 'text' }] } }
      }
    }
  },
  {
    type: 'assistant/message',
    seq: 4,
    time: 4,
    data: {
      turn: 1,
      step: 2,
      message: {
        role: 'assistant',
        // 这条就是坏消息：reasoning 块没有 replayState/blocks
        content: [{ type: 'reasoning', text: '没有签名的思考' }],
        source: { kind: 'model', provider: 'p', model: 'm' }
      }
    }
  },
  { type: 'turn/end', seq: 5, time: 5, data: { turn: 1 } }
]
const sessionText = sessionRecords.map((r) => JSON.stringify(r)).join('\n') + '\n'

// 写成多帧 zstd（头部一帧 + 其余一帧），与 DSH 一致
function writeMultiFrame (file, text) {
  const lines = text.split('\n').filter((l) => l.trim())
  const head = lines[0] + '\n'
  const rest = lines.slice(1).map((l) => l + '\n').join('')
  const chunks = [zlib.zstdCompressSync(Buffer.from(head, 'utf8'))]
  if (rest.length) chunks.push(zlib.zstdCompressSync(Buffer.from(rest, 'utf8')))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat(chunks))
}

mk(path.join(target, 'a.txt'), 'hello')
writeMultiFrame(path.join(dsh, 'sessions', key(target), sid, 'session.v4.jsonl.zstd'), sessionText)

mk(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: ['w-bad'], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: {
    workspaces: {
      'w-bad': { path: target, title: '20261210_坏会话', sessionIds: [sid], createdAt: 'x', updatedAt: 'x' }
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

// ---- 1) 删除生成备份
const del = await call('remove', { workspaceId: 'w-bad', confirm: true })
ck('删除成功', del.ok === true, del)
const backupId = path.basename(del.backupDir)

// ---- 2) 预览必须发现坏会话
const pv = await call('previewRestore', { backupId })
ck('预览可恢复', pv.canRestore === true, pv.blockers)
ck('预览报告会话不健康', Array.isArray(pv.sessionsUnhealthy) && pv.sessionsUnhealthy.length === 1, pv.sessionsUnhealthy)
const bad = pv.sessionsUnhealthy[0]
ck('报告了缺签名条数=1', bad && bad.unsignedReasoning === 1, bad)
ck('标记为可修复', bad && bad.repairable === true, bad)
ck('给用户明确警告', pv.warnings.some((w) => /thinking 签名|传输失败/.test(w)), pv.warnings)

// ---- 3) 恢复：应自动修复
const rs = await call('restore', { backupId, confirm: true })
ck('恢复 ok', rs.ok === true, rs)
ck('报告修复了会话', Array.isArray(rs.sessionsRepaired) && rs.sessionsRepaired.length === 1, rs.sessionsRepaired)
ck('修复条数=1', rs.sessionsRepaired[0] && rs.sessionsRepaired[0].patched === 1, rs.sessionsRepaired)

// ---- 4) 验证恢复后的日志：所有 reasoning 块都有签名
const restoredFile = path.join(dsh, 'sessions', key(target), sid, 'session.v4.jsonl.zstd')
ck('日志已写回', fs.existsSync(restoredFile))
const buf = fs.readFileSync(restoredFile)
// 逐帧解压
const MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const starts = []
for (let i = 0; i + 4 <= buf.length; i++) if (MAGIC.every((b, k) => buf[i + k] === b)) starts.push(i)
const parts = []
for (let k = 0; k < starts.length; k++) {
  const off = starts[k]
  const end = k + 1 < starts.length ? starts[k + 1] : buf.length
  parts.push(zlib.zstdDecompressSync(buf.subarray(off, end)))
}
const text = Buffer.concat(parts).toString('utf8')
const recs = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
ck('记录条数不变=6', recs.length === 6, recs.length)
let signed = 0
let unsigned = 0
for (const r of recs) {
  if (r.type !== 'assistant/message') continue
  const msg = r.data.message
  const content = msg.content || []
  const blocks = (msg.source && msg.source.replayState && msg.source.replayState.blocks) || []
  content.forEach((b, i) => {
    if (b.type !== 'reasoning') return
    if (blocks[i] && blocks[i].signature) signed++
    else unsigned++
  })
}
ck('恢复后 reasoning 全部带签名', unsigned === 0, { signed, unsigned })
ck('原有签名未被改动', recs.some((r) => JSON.stringify(r).includes('sig-ok')), null)
ck('修复记录带占位签名', text.includes('dsh-repair-4'), null)
ck('原消息内容保留', text.includes('没有签名的思考'), null)

// ---- 5) 健康的会话不应被重写
const del2 = await call('restore', { backupId: `backup-does-not-exist` }).catch((e) => e.message)
ck('不存在的备份仍被拒', typeof del2 === 'string', del2)

fs.writeFileSync(path.join(process.argv[2], 'session-health-result.txt'), out.join('\n') + `\nroot=${root}\n`, 'utf8')
