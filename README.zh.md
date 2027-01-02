# dsh-subagent-codex-native

[![CI](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-subagent-codex-native.svg)](https://www.npmjs.com/package/dsh-subagent-codex-native)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

[English](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/README.md)

DSH Host 插件，通过本机独立的官方 Codex CLI `app-server --stdio` 提供可续跑、可交互的原生编程子代理。包名为 `dsh-subagent-codex-native`，插件名为 `subagent-codex-native`。零 npm 依赖，无需构建，仅使用 Node.js 内置模块。

内部组件边界、数据流、持久化状态与恢复约束见[架构文档](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/docs/architecture.md)。

## 模式对比

| | 直接工具（默认） | Relay 子代理（`relay.enabled: true`） |
| --- | --- | --- |
| 交互入口 | 六个 `codex_*` 工具，覆盖启动、等待、追加指令、中断、回答提问与状态查询 | 本机可续跑的 `subagent_codex`，配合 `list_agents`、`send_message`、`interrupt_agent` 与原生完成通知 |
| Codex worker | Host 共用一个 `app-server` 客户端；保存 `thread_id` 可在多次调用及重启后继续 | 每个子代理拥有独立的 `app-server` 进程与绑定的 Codex 线程，由本地确定性 relay 适配器（`codex-relay-v1`）驱动，不调用模型 API |
| 工具可见性 | 默认暴露全部六个直接工具 | 默认隐藏六个直接工具；使用 `directTools: 'always'` 或 `relay.exposeDirectTools: true` 开启 |
| 提问处理 | 通过 `codex_respond` 提供经校验的人工回答 | 自动返回空响应（`{ answers: {} }`），不代选选项或编造答案 |

两种模式均采用 DSH 0.4 辅助模型审批与 Codex `on-request` 策略；审批不可用或失败时明确拒绝，本地路径与凭据防护、沙箱限制及硬性拒绝规则继续生效。Codex 保持自身原生指令、工具、登录与配置；任务只收到传入的 prompt，不共享 DSH 对话上下文。不监听端口，不回放或改写历史，也不代理模型 API 流量。辅助审批可能调用其配置的模型。

## 运行要求

- Node.js >=22
- 独立官方 Codex CLI >=0.179.0（Windows 推荐指定 `codex.exe` 的绝对路径）
- DSH `>=0.4.0-rc.1 <0.5.0-0`

## 安装

通过 DSH 插件管理器从 npm 安装：在 **Plugins → Add plugin** 中输入 `dsh-subagent-codex-native`，或由 Host 的 `plugin_manager` 使用 `install_bundle` 并将 target 设为 `dsh-subagent-codex-native`。安装本地检出时，改用 **Plugins → Add plugin** 选择本项目目录，或将绝对目录路径传给 `install_bundle`。安装会修改 DSH profile，需要明确授权；本工程不自动安装插件或修改 profile。

安装后建议为插件行显式配置，因为配置覆盖会替换整个 `config` 对象：

```yaml
- id: dsh-subagent-codex-native
  config:
    codexBin: 'C:\absolute\path\to\codex.exe'
    workspaceRoots:
      - 'E:\absolute\project'
    sandbox: workspace-write
    networkAccess: true
```

## DSH 0.4 迁移

将 DSH 升级至 `>=0.4.0-rc.1 <0.5.0-0`，激活 `auxiliaryModel` 与 `llm` 服务，并为 `codex-bridge-approval` 槽位配置可用的辅助模型路由。依赖审批前，先通过 `codex_status` 确认 `approval_mode` 为 `dsh-auxiliary-review`。此前由本地白名单放行的操作，在 Codex 请求审批时也必须经过辅助模型审查。仍使用 DSH 0.3 的用户须停留在较早的兼容插件版本。

## 配置

### 核心配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `codexBin` | `codex` | 独立官方 Codex CLI 路径 |
| `workspaceRoots` | `[process.cwd()]` | 允许的工作区绝对目录 |
| `sandbox` | `workspace-write` | Codex 沙箱，可选 `read-only` |
| `networkAccess` | `true` | 在每次 `turn/start` 的 sandboxPolicy 中显式传入 |
| `approvalTimeoutMs` | `20000` | 一次辅助审批的超时时间（毫秒） |
| `toolPrefix` | `codex_` | 六个工具的名称前缀 |

### 辅助审批

直接工具与 relay 模式均要求 DSH 0.4 的 `auxiliaryModel` 与 `llm` 服务已激活，且辅助模型路由可用。插件在运行时通过 `AuxiliaryModel.bindSlot` 注册 `codex-bridge-approval` 槽位，默认模型选择为 `auxiliary`，因此无需在 `cordis.patch.yml` 中另加槽位行。辅助审批可能调用选定的模型。共享的本地路径与凭据防护、沙箱限制及硬性拒绝规则继续生效，辅助审批不能绕过这些限制。

审查器就绪且可用时，公开的 `approval_mode` 为 `dsh-auxiliary-review`；服务缺失、未激活、损坏或被移除时为 `dsh-auxiliary-unavailable`。审批不可用时明确拒绝请求，不再提供确定性或细粒度审批回退。

服务移除或替换会使旧审查器及待处理审批失效。不可用或损坏状态会一直保留，直到 DSH 响应服务变化重新初始化审查器，或重新加载插件，并成功创建新的可用审查器。失败或被拒绝的审批不会自动重试。

审批早于启动响应到达时，只要其存活 turn 与已接纳任务匹配，仍会执行一次审查。过期或其他 turn 的请求继续拒绝；策略变化、Stop、进程退出及卸载仍会撤销待处理审批。

### Relay 模式

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `directTools` | `'auto'` | 六个直接工具的暴露策略：`'auto'`（未开启 relay 时开启）、`'always'`（强制开启）或 `'never'`（强制关闭） |
| `relay.enabled` | `false` | 启用本地 relay 路由（`codex-native-relay` adapter、`codex-native-relay` preset 与 relay 版 `subagent_codex`）；默认关闭 |
| `relay.registerSubagentTool` | `true` | `relay.enabled` 时在内存中通过 `ctx.subagents`（`spawn` + relay preset）挂载 `subagent_codex`。不修改任何磁盘 YAML 文件；仅在本进程内存中停用会冲突的 `tool-subagent` 行，并在卸载时恢复 |
| `relay.exposeDirectTools` | `false` | 在 `relay.enabled` 为 `true` 时仍同时暴露六个直接工具（显式 `directTools: 'always'` 或 `'never'` 优先级更高） |
| `relay.waitSliceMs` | `8000` | relay 工具把控制权交还 child loop 以接纳新消息前的有界等待毫秒数（新消息到达会提前唤醒） |
| `relay.maxDepth` | `1` | 传给 `spawn` provider 的 relay `subagent_codex` 委派深度上限 |
| `relay.uncertainBudgetMs` | `90000` | 未确认的 Codex 提交持续对账的最长毫秒数；超时后明确失败该轮且绝不盲目重发 |
| `relay.stateDir` | 未设置 | 可选的宿主可信绝对目录，用于原子状态快照；必须与全部配置工作区及 worker 实际临时可写域隔离。拒绝链接、硬链接状态文件以及被替换的目录或文件。child 具有可验证的公开持久化 backend 时也支持只使用 Session 持久化 |

当 `relay.enabled` 为 `true` 时，Host 注册 `codex-native-relay` `LlmAdapter`（模型 `codex-relay-v1`）、`codex-native-relay` Agent preset（仅暴露 `codex_relay_step`，只接受委派子代理会话：`origin: subagent`、`delegationDepth >= 1`、具有 `parentSession` 且 preset 匹配）以及 Host broker。每个子代理拥有独立的 app-server 进程与一个绑定的 Codex thread，并与当前 DSH `sandboxPolicy` mode 做权限交集（`danger-full-access` 自动降为 `workspace-write`）。

用户可见的 relay 行为：

- `subagent_codex` 是 **DSH 本地可续跑子代理**，而非官方一次性 Codex provider；`list_agents`、`send_message`、`interrupt_agent` 以及原生完成通知均按普通本地 DSH 子代理工作。
- Codex turn 运行期间，lead 新消息通过 `turn/steer`（携带 `expectedTurnId` 与 `clientUserMessageId`）注入当前 turn；若 turn 恰好在 steer 到达前完成，未投递的消息会自动在**同一** Codex thread 上开启新 turn。Web UI 中按 Enter 排队的 `next-turn` 消息会提前让出当前 DSH 轮次以便及时接纳。
- relay 提问在校验存活请求、turn 与进程后自动收到空响应（`{ answers: {} }`），不代选选项或编造人工答案；投递失败会明确结束当前 relay 调用。直接工具的提问仍需通过 `codex_respond` 提供经校验的人工答案。
- 取消（工具 signal abort、`interrupt_agent`、浏览器 Stop）会触发子代理代次栅栏并中断 Codex turn；之后仍可在同一 Codex thread 上继续。若 Stop 在 `turn/start` 通过发送守卫前到达，会清除该预写意图并保留已消费的停止输入，后续同线程消息不会被误判为不确定；已通过发送守卫的请求仍保持保守对账。
- 未确认的提交按 `clientUserMessageId` 与接收进程的精确身份对照 Codex 历史对账，绝不盲目重发；无法证明送达或未送达时保持 `uncertain`，`relay.uncertainBudgetMs` 耗尽后明确失败该 DSH 轮次并保留未确认提交供后续对账。
- 快照与子代理 Session 插件记录的 `threadId` 和输入游标必须一致；记录冲突、快照损坏或不受支持、绑定的 Codex rollout 缺失/损坏，或持久化写入失败都会明确失败，绝不静默新建 thread 或在缺少持久化意图时发送请求。Stop 会将取消输入保存到独立账本，被 Stop 取消的输入不会在恢复后重新触发；未被取消且已证明未送达的输入仍可重新投递。
- 每次操作读取真实 child 当前的本机工作目录与沙箱策略。目录变化后沿同一 Codex thread 跟随新目录；目录变化或权限收紧时先确认旧任务结束再接纳新工作，保留尚未投递的消息且不自动重放旧工作。权限放宽时，运行中的旧 turn 仍受入场权限上限约束。
- relay 子会话使用固定模型路由，误改模型选择或调用 DSH 压缩（含指定独立摘要模型）会在调用其他模型前明确拒绝。委派不依赖 lead 选择的执行宿主，Codex、凭据与文件系统均保持在本机。
- 重新加载将注册交接给最新实例，根作用域与子作用域 Host 可共存且各作用域保持唯一委派工具；卸载会隔离待完成的恢复并恢复仍持有所有权的遗留行，全程不写 YAML。
- 首版边界：支持文本任务与 lead→child 消息；暂不支持 Codex 反向调用 DSH 协作工具、Team/workflow 集成、structured output、多模态输入、子代理模型切换及 Codex 内部轨迹 UI 展示。

深度持久化、恢复、交接与安全不变量见[架构文档](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/docs/architecture.md)。

当 `relay.enabled` 为 `false`（默认）时，本插件不挂载 `subagent_codex`。六个直接工具按下方说明工作，同样要求完成上述辅助审批配置。

## 工具

| 工具 | 用途 |
| --- | --- |
| `codex_run` | 新建线程或按 `thread_id` 续跑，等待后返回快照 |
| `codex_wait` | 等待一个或多个线程，支持 `all` / `any` |
| `codex_steer` | 向运行中的 turn 追加指令而不中断 |
| `codex_interrupt` | 中断当前 turn，保留线程供后续继续 |
| `codex_respond` | 按 `request_id` 回答待回答请求，答案按问题 id 提供 |
| `codex_status` | 查询线程状态、最近输出、待回答问题及 `approval_mode`：`dsh-auxiliary-review` 表示审查器就绪，`dsh-auxiliary-unavailable` 表示审批请求会被拒绝 |

`codex_run` 默认等待 45 秒（`wait_seconds`）后返回状态快照。返回 `inProgress` 时可继续 `codex_wait`、`codex_steer` 或 `codex_interrupt`；返回 `waitingForInput` 时需通过 `codex_respond` 按 id 提供完整回答（选项题必须使用精确 label，`isOther` 为 true 时除外；secret 回答不会回显）。保存 `thread_id` 可在重启后继续已持久化的线程；持久化由 Codex 自身管理，尚未产生持久化 turn 的线程可能无法恢复。

## 测试

```sh
node scripts/test.cjs
node scripts/test.cjs --dsh 'C:\absolute\node_modules\@deepseek-ai\dsh'
node scripts/test.cjs --npm 'C:\absolute\node_modules\npm\bin\npm-cli.js'
```

`npm test` 是同一脚本的别名。`--dsh` 可重复传入，指向已安装的 `@deepseek-ai/dsh` 包目录；`--npm` 执行离线包文件检查。测试在隔离的临时副本中运行，使用假 API key，不联网、不监听端口，也不运行真实 Codex 或使用账号。

版本范围接受测试与源码比对本身不能证明真实运行时集成。测试套件已在隔离临时目录中分别安装的真实 DSH `0.4.0-rc.1` 与 `0.4.0-rc.2` 上以 `--dsh` 和 `--npm` 运行，两版均通过完整套件，覆盖真实 DSH 兼容性、工具 schema 与 Loader/YAML 集成、JSONL 与 SQLite Session 持久化以及 Host 作用域集成。这些测试使用隔离的 mock Codex app-server 与合成的模型/辅助服务夹具，不覆盖实际启动的生产 DSH profile 或浏览器 UI、真实 Codex CLI/账号，也不覆盖 Linux/macOS/Node 22 运行时。声明的兼容范围保持为 `>=0.4.0-rc.1 <0.5.0-0`；通过 `--dsh` 执行的已安装包检查仅适用于实际传入的版本。
