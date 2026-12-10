# DSH 内存守护 — cmccjiang 维护版

**`@cmccjiang/dsh-memory-watchdog` · `0.11.1-preview.1` · Windows x64 / DSH `0.2.2-rc.3` / Node 24+**

[English](README.en.md) · [来源与许可](NOTICE.md) · [验证范围](docs/VALIDATION.md)

自动监测 Host 的 V8 堆和 Windows 提交内存，在压力升高时给出提示、暂停新增高负荷堆诊断，并在模型步骤开始前等待内存恢复。冷历史加载先检查物理文件大小和保守预算，避免一次性解码大文件产生高峰。

这是 [elegant01/dsh-memory-watchdog](https://github.com/elegant01/dsh-memory-watchdog) 的 MIT 派生维护版，基于此前的本地修复。原作者署名和许可均已保留；此仓库不代表上游或 DSH 官方。版本标为预览：公开包完成源码和打包检查后，仍需完成干净配置安装及浏览器显示验收，详见验证记录。

## 安装

在 DSH 插件管理器的 **发现 → 管理索引源 → 添加索引源** 中添加：

```text
https://raw.githubusercontent.com/cmccjiang/dsh-memory-watchdog/main/market/index.json
```

打开条目检查版本和来源，再通过插件管理器安装。没有自定义索引入口时，可使用索引中 `source.commit` 对应的固定 Git 安装规格。包中已包含客户端与 PowerShell 资源，无需构建脚本或编译器；未发布到 npm。

**已有旧版时先保存进行中的工作，禁用原 `dsh-memory-watchdog` bundle 及本地日常设置包 `@local/dsh-memory-daily-settings`，再启用本维护版。** 它们复用持久化服务、HTTP 路由、面板和本地诊断目录，不能同时运行。仅关闭旧版某个插件行不足以移除旧 bundle 的持久化/query 补丁；请在插件管理器中禁用对应 bundle。本维护版已经整合日常默认值，不再需要那个设置包。

本包会替换原 JSONL 持久化 provider，并覆盖 SessionQuery 的四项配置。安装器提示需要重启时，在工作保存后按提示重启 DSH；刷新网页不能更新 Host 模块。不要手改 profile 或在 profile 中运行 npm/pnpm。

## 使用与默认值

安装启用后自动检测。打开 **设置 → 插件 → DSH 内存守护（cmccjiang 预览版）** 查看 Host 堆/保护预算、系统提交内存、进程归因、近期事件和本地崩溃线索；客户端还提供状态浮层。元数据和源码可检查，公开包的实际浏览器显示尚未验收。

| 项目 | 公开版默认值 |
| --- | --- |
| Host 模型步骤保护 | 开启；软预算 1024 MiB，且不超过真实 V8 上限的 70% |
| 系统预警 / 危险 / 连续确认 | 80% / 90% / 3 个样本；危险判定同时参考可用 commit 与绝对兜底 |
| 结构雷达 `pluginMemory` | 开启；观察插件注册的定时器与监听器，有开销 |
| 周期堆采样 `pluginSampling` | **关闭**；手动分析仍可用；启用后的间隔 30 分钟、窗口 5 秒 |
| 压力退让 `pressureBackoff` | 开启 |
| 自动重启 `autoRestart` | **关闭** |
| 崩溃自动续接 `resumeAfterCrash` | **关闭** |
| 冷历史物理文件上限 | 64 MiB；超限拒绝加载并保留文件 |
| 冷加载预算估算 | 文件字节 × 6 + 128 MiB 余量；单个重活通道，最多 8 个等待项 |
| SessionQuery | `path: ':memory:'`、`openAt: never`、persisted read 并发 1、prepared cache 1 |

Host 采样按真实 `v8.getHeapStatistics().heap_size_limit` 计算；`heapTotal` 只表示已分配容量。`arrayBuffers` 已包含在 `external` 中，不重复计数。独立的 Host 尾部记录每 5 秒采集、每轮最多 12 点，轮次归档数量有限；系统采样过期时明确标为 unknown。

Host 达到预算 80% 时暂停新增高负荷堆诊断；达到预算时，新的模型步骤等待恢复，并保留已认领的普通输入与 steering 输入。取消或卸载会结束等待。保护不能拦住 hook 之前的系统提示/工具解析，也不能限制其他插件或 native 分配；它不是硬 RSS 上限，不能保证消除所有 OOM。

## 大历史如何继续

冷历史保护不会删除、压缩或截断会话。超过 64 MiB 的来源会被拒绝常规冷加载。可搭配 [超大会话档案插件](https://github.com/cmccjiang/dsh-session-archive) 有界查看与搜索，再整理交接到新会话的未发送草稿。两个插件职责不同；安装本包不会自动安装档案插件。

## 诊断数据和可选动作

- 默认监测读取本机性能、进程信息和崩溃线索，并在 `DSH_HOME/memory-watchdog` 保存有限的事件、趋势和诊断状态；插件不主动上传这些内容。
- 堆归因是窗口中的分配和结构趋势信号，不是每插件的真实 RSS，也不能单凭排名证明泄漏。堆采样、快照和快照对比可能暂停 Host 或增加内存压力；高压时拒绝新增操作。
- 手动导出的诊断 JSON 会替换用户根目录并缩短会话标识，但不能保证去除所有敏感信息。堆 profile / snapshot 含原始内存内容；分享任何诊断前请自行检查。
- 本包保留上游的手动进程结束、遗留进程检查、转储头部解析和可选重启/续接能力。默认不会自动结束其他进程、修改分页文件或系统设置。
- 若主动开启自动重启，它会重启整个 DSH Desktop，可能丢失未发送草稿；若开启崩溃续接，它会按原会话的工具与权限自动提交续接任务。启用前请阅读设置页说明。
- 当前 DSH 0.2.2-rc.3 的连接层在桥接这些 HTTP 路由前验证 Host/Origin 和认证，并只允许 owner 访问 exact fetch。该结论来自安装源码核查，尚未做真实浏览器认证测试；详情见验证记录。仅支持此版本。

## 开发与验证

```sh
node scripts/check-release.mjs
node --test tests/*.test.js
npm pack --ignore-scripts --dry-run --json
```

安装环境集成测试：设置 `DSH_NODE_EXECUTABLE` 为匹配的 Electron，`DSH_INSTALL_DIR` 为该安装的 `@deepseek-ai/dsh` 包后，运行 `node scripts/run-installed-tests.mjs`。测试使用临时合成会话，不启动真实守护或重启 helper。普通 Node 测试明确跳过需要 DSH 的项目。

实际打包与发布步骤见 [发布说明](docs/RELEASING.md)。仓库包含合成测试和校验脚本；安装包不包含测试、日志、用户数据、依赖目录或堆转储。

## 停用与回退

在插件管理器中禁用/移除本 bundle，并按反馈重启。其持久化/query 补丁将从组合配置中移除；原始会话、草稿及本地诊断文件不会被删除。需要回到旧版时，先停用本维护版，再启用原 bundle 和原设置层，不能并行启用两个守护。

## 许可

[MIT](LICENSE)。上游版权、维护差异和版本来源见 [NOTICE.md](NOTICE.md)。
