# 工作删除 / 恢复插件 —— 实现与验证记录

## 插件位置

`D:\Harness Record\0_Harness Tools Work\20261124_工作删除工具`
（Profile：`C:\Users\BDJC_\.dsh\profiles\desktop`，以 `@local/dsh-work-deleter` 链接安装）

面板在侧边栏底部「迁移」右边，一个按钮、两种模式（顶部「删除 / 恢复」切换）。

## 结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host：删除（list / preview / previewMany / remove / removeMany）+ 恢复（listBackups / previewRestore / restore）+ HTTP 路由 + 命令桥 |
| `client.js` | Client：侧边栏「删除」按钮（order 30）+ 删除/恢复双模式三步面板 |
| `cleanup.ps1` | Windows 占用文件兜底清理（自身也校验禁区） |
| `locale/{zh,en}.json` | 插件管理器展示的标题与说明 |
| `docs/tests/*.mjs` | 回归测试（删单 / 批量 / 恢复） |
| `icon.svg`、`docs/DETAIL*.md`、`docs/preview.svg` | 展示资源 |

## 删除语义

一个「工作」= 三块：工作目录（登记里的 `path`）、会话目录
（`<DSH_HOME>/sessions/<projectKey(path)>/<sessionId>/`，projectKey 照抄
`dsh-session-persistence-jsonl`）、以及 `workspace.json` 的登记（表项 + 顺序 +
默认工作 + 归档/置顶标记）。

顺序：**先完整备份 → 再摘登记 → 最后删磁盘**。备份失败直接中止；
路径被护栏拒绝时一个文件夹都不碰，只摘登记。

## 两个操作级别（v1.5.0 新增会话级）

面板顶部有两组切换：**删除 / 恢复** × **工作 / 会话**。

| 级别 | 删除什么 | 恢复什么 |
|---|---|---|
| **工作** | 工作目录 + 该工作名下所有会话 + 登记 | 整个工作回来（目录树、会话、登记） |
| **会话** | 单个会话目录 + 从所有登记里摘掉它 | 会话目录放回原位置 |

**会话级的必要性**：侧边栏的「未分组」里的会话不属于任何工作区（`workspace.json`
里没有任何登记引用它们），工作区级删除根本列不出来，所以必须单独支持。

会话列表默认只显示**未分组**的（勾选「显示已归组会话」可看全部），因为已归组的
会话已经在工作区删除里覆盖了。

## 恢复语义

备份目录（`~/.dsh/storages/work-deleter/backup-<时间戳>[-N]/`）里存了：

```
workdir/           完整目录树（还原「结构」靠它）
sessions/<会话id>/  会话日志
workspace.json     删除前的全量登记（用来还原标题、会话归属、顺序位置）
manifest.json      原工作路径、会话目录列表、文件清单
```

恢复做三件事：把 `workdir/` 的目录树写回目标路径、把会话日志写回
`<projectKey(新路径)>/<会话id>/`、把登记补回 `workspace.json`（顺序插回原位）。

**恢复只写不删**，且：
- 默认只补缺失文件，勾选「允许覆盖」才用备份版本覆盖同名文件；
- 会话日志已存在时默认不覆盖；
- 当前登记里已有同路径时不重复登记；
- 目标路径可改（恢复到别处），会话目录会按新路径重新归档；
- 目标路径同样过安全护栏（只允许写进用户目录或已登记工作区所在的目录，且父目录必须存在）。

### 会话级恢复（v1.5.0）

会话备份单独存放，`manifest.json` 里带 `kind: 'session'` 区分：

```
session/<会话id>/  该会话目录的全部文件
workspace.json     删除前的登记（用于核对）
manifest.json      kind / sessionId / sessionCwd / sessionTitle
```

恢复时按 `sessionCwd` 重算 `projectKey`，把会话目录放回
`<DSH_HOME>/sessions/<projectKey>/<会话id>/`。

规则：
- 本机已有同名会话 → **跳过**（勾选「覆盖已存在的会话」才重写）；
- 全部被跳过时整体 `ok: false`，不会假装成功；
- 只写不删，不动任何工作目录。

## 安全护栏（Host 侧强制）

删除：
- 路径必须绝对且已规范化（含 `..` 直接拒绝）
- 拒绝：盘符根、用户主目录（及其上级）、DSH 数据目录（及其上下级）、插件备份目录
- 必须位于用户主目录，或某个已登记工作目录的上方 3 层以内
- 目录下还登记着别的「工作」（容器目录）→ 阻止整目录删除
- 有 active 定时任务引用该工作的会话 → 拒绝

**绝不允许删插件自己**（2026-11-24 事故后补的）：
- 插件自身的代码目录、DSH 安装/配置目录、Host 进程 cwd 及其上级，一律拒绝
- 面板里这几行会打上「插件自身，不可删」标签，复选框禁用，且不参与「全选」
- 该护栏只作用于**删除**；恢复只写不删，父目录是插件目录的父级必须放行
  （否则 `D:\Harness Record\0_XXX` 这类恢复目标会被自己的护栏误拦）

恢复：
- 备份标识必须是 `backup-[0-9A-Za-z_-]+` 且真实路径落在备份区内（防路径穿越）
- 目标父目录必须存在且在允许根里（不受上面那条「插件自身」限制）
- 不允许把文件直接写进插件自己的代码目录（会覆盖插件文件）
- 只写不删

通道：只接受本机回环地址；Client 打不通 HTTP 时自动退回命令桥（与「迁移」插件同款）。

## 会话日志体检与修复（1.4.0）

DSH 的会话日志是**多帧 zstd**：刚打开一帧，之后每次追加一帧。当成单个压缩流读只能拿到第一帧，
后面的历史全丢。现在按帧魔数切分、逐帧解压再拼回（`readSessionText`），确保读全。

恢复时对每个会话日志做体检（`inspectSessionText`）：

| 问题 | 检测 | 处理 |
|---|---|---|
| reasoning 块缺 `signature` | 对比 `message.content[]` 与 `source.replayState.blocks[]` | 补占位签名 `dsh-repair-<seq>`，重新压回 |
| 轮次没闭合（有 `turn/start` 无 `turn/end`） | 统计配对 | 记入报告供用户判断 |
| 某帧解不开 | 逐帧 try/catch | 原样写回，并在失败清单里标出 |
| JSON 行损坏 | 逐行解析 | 计入 `badLines` |

**为什么必须修 thinking 签名**：开了 thinking 模式后，历史里的 assistant 消息必须把
`content[].thinking` 连签名原样回传。缺签名会让**后续每一次请求都失败**，而且错误被
归成 `TRANSPORT`（看起来像网络问题），重试和换模型都救不回来——整段历史本身坏了。
补占位签名只让结构重新合法，不伪造任何模型输出（这些消息本来就没被服务端确认过）。

预览阶段就会把这些情况写进 `warnings` 与 `sessionsUnhealthy`，不用等恢复完才发现。

## 已知边界

- 删除后工作注册表在 DSH 内存里还有缓存，**重启 DSH** 后侧边栏才彻底一致；恢复同理（恢复完要重启才出现在侧边栏）。
- 直接改 `workspace.json` 与 registry 的提交顺序一致（先顺序、后表），语义等价于一次 delete/create，
  但没有 `pendingMutation` 标记（启动自检不会因此报错）。
- 会话目录实际只有 `session.v4.jsonl.zstd` 一种文件（全量核查过）。
- 已修复 `workspaceIds` 死代码：旧格式没有顺序表时现在会真正重建（原先自己跟自己比，永远为 false）。

## 验证记录

| 测试 | 结果 |
|---|---|
| `docs/tests/reg.mjs` | 10 项 PASS（单删、归档/置顶清理、备份完整性、缺确认被拒） |
| `docs/tests/bulk-test.mjs` | 24 项 PASS（多选、容器拦截、混合批次删3跳1、磁盘与登记同步、每项独立备份） |
| `docs/tests/restore-test.mjs` | 43 项 PASS（备份识别、目录树/中文名/嵌套结构回填、会话归位、登记与顺序、二次恢复幂等、换路径恢复、路径穿越与越界拒绝） |
| `docs/tests/bulk-restore-test.mjs` | 25 项 PASS（批量恢复、幂等、混合坏 id、插件自身目录不可删 + isSelf 标记） |
| `docs/tests/session-health-test.mjs` | 16 项 PASS（缺签名被发现、标记可修复、恢复时自动补签名、原签名不被改动、记录数不变、原内容保留） |
| `docs/tests/real-guard.mjs` | 真实环境只读核对：3/3 个涉及插件目录的工作全部拒绝删除；15 个备份中 13 个可恢复 |
| 会话级 e2e（已并入上表流程） | **19 项 PASS**：listSessions 识别未分组会话与标题、缺确认被拒、删除并生成备份、备份记录 cwd/标题、恢复还原（两轮对话内容完整）、重复恢复跳过且整体不报成功、勾选覆盖可重写 |

真实数据核对（本机 2026-11-29）：会话总数 45、未分组 11、有标题 36
（其余是 0KB 空会话，本来无内容）。

安装态：`include:dsh-work-deleter` 为 `enabled: true` / `fiberPhase: active`；
HTTP 路由 `/plugin-http/dsh-work-deleter` 在运行中的 Host 上返回 200。

浏览器内的实际观感未截图验证（本会话无浏览器控制能力）。

## 事故记录（2026-11-27）

工作 `20261124_工作删除工具` 的会话从第 10 轮起每轮都报
`DeepSeek Messages transport failed`，连发 5 个「？」全部无响应，换模型、关 thinking 都无效。

根因不在网络也不在恢复流程：会话里 `seq=3447` 的 assistant 消息**只有 reasoning、
没有 `replayState.blocks`**，即缺 thinking 签名。它产生于 2026-11-24 把 reasoning effort
从 `off` 调到 `high` 的那一刻（首次请求即返回 400：`content[].thinking ... must be passed back`）。
此后整段历史不再合法，每次发送都在客户端就失败，被归为 `TRANSPORT`。

处置：按帧解出全部 4153 条记录，只给那 1 条补占位签名后重新压回；原文件备份在
`~/.dsh/storages/work-deleter/manual-repair-20261127/`。校验结果：276 个 reasoning 块全部带签名，
4153 条记录完整，逐帧解压无损失。

由此给插件加的防护：恢复会话前自动体检并修复（见上节），避免把这类坏历史再恢复出来。

## 事故记录（2026-11-24）

用户用「全选删除」时，把插件自己的工作目录一起删掉了。插件是 `link:` 安装的，
源码在 `D:\Harness Record\0_Harness Tools Work\20261124_工作删除工具`，目录一删插件就没了。
用户用「迁移」导入 + 备份恢复把它救了回来。

根因：护栏只防「别人的东西」（用户目录、DSH 数据、容器目录），没防「插件自己」。
修复：见上面「绝不允许删插件自己」。另外恢复功能也加了「不能恢复到插件代码目录里」。
