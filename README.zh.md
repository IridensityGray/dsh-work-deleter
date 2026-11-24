# dsh-work-deleter

DeepSeek Harness 插件：把一个工作作为整体删除——工作目录、会话日志和
`workspace.json` 登记一起处理，并能从完整备份恢复。

![侧边栏底部的删除按钮与三步确认面板](docs/preview.svg)

## 删除

侧边栏底部「迁移」右边多一个按钮。在面板顶部选择**删除**，勾选一个或多个工作
（支持全选），核对将删除的路径，然后输入确认词。

顺序是：**完整备份 → 摘登记 → 删磁盘**。备份失败会在碰任何文件之前中止。

被安全护栏或活动定时任务拦下的工作会列出并跳过，其余继续。

## 恢复

在同一面板选择**恢复**，挑一个备份。目标路径可以改；默认只补缺失文件，
勾选「允许覆盖」才替换同名文件；登记会插回原来的位置。恢复只写不删。

## 备份

每个被删的工作单独备份在 `<DSH_HOME>/storages/work-deleter/backup-<时间戳>/`，
内含完整目录树、会话日志、删除时的 `workspace.json` 和清单。

## 安全

删除会拒绝盘符根、用户主目录、DSH 数据目录、备份目录、含有其他已登记工作的目录、
被活动定时任务引用的工作，以及插件自身代码和 DSH 安装目录。恢复不会写进插件自己的代码目录。

## 限制

- **删除或恢复后重启 DSH**；运行中的 Host 还持有内存里的工作区缓存。
- 大目录删除前会先完整备份，空闲磁盘需要大于目录体积。
- 在 Windows 上开发和测试，其他平台未验证。

## 安装

```sh
dsh plugin --profile <profile> add @iridensity_gray/dsh-work-deleter
```

安装后重启 DSH，侧边栏按钮才会出现。

## 卸载

```sh
dsh plugin --profile <profile> remove @iridensity_gray/dsh-work-deleter
```

## 许可证

MIT
