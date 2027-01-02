# dsh-subagent-codex-native

[![CI](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-subagent-codex-native.svg)](https://www.npmjs.com/package/dsh-subagent-codex-native)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

[English](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/README.md)

DSH Host 插件，通过本机独立的官方 Codex CLI `app-server --stdio` 提供可续跑、可交互的原生编程子代理。包名为 `dsh-subagent-codex-native`，插件名为 `subagent-codex-native`。零 npm 依赖，无需构建，仅使用 Node.js 内置模块。

## 运行要求

- Node.js >=22
- 独立官方 Codex CLI >=0.179.0（Windows 推荐指定 `codex.exe` 的绝对路径）
- DSH `>=0.4.0-rc.1 <0.5.0-0`

## 亮点

- 可续跑线程：保存 `thread_id`，可在多次调用及重启后继续同一 Codex 线程。
- 六个工具覆盖启动、等待、追加指令、中断、回答提问与状态查询。
- 审批仅采用 DSH 0.4 辅助模型审查与 Codex `on-request` 策略；审批不可用或失败时明确拒绝，本地路径与凭据防护及硬性拒绝规则继续生效。
- Codex 保持自身原生指令、工具、登录与配置；任务只收到传入的 prompt，不共享 DSH 对话上下文。
- 不监听端口，不回放或改写历史。确定性的 relay 适配器不调用模型 API；独立的辅助审批审查器可能调用其配置的模型。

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

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `codexBin` | `codex` | 独立官方 Codex CLI 路径 |
| `workspaceRoots` | `[process.cwd()]` | 允许的工作区绝对目录 |
| `sandbox` | `workspace-write` | Codex 沙箱，可选 `read-only` |
| `networkAccess` | `true` | 在每次 `turn/start` 的 sandboxPolicy 中显式传入 |
| `approvalTimeoutMs` | `20000` | 一次辅助审批的超时时间（毫秒） |
| `toolPrefix` | `codex_` | 六个工具的名称前缀 |
| `directTools` | `'auto'` | 六个直接工具的暴露策略：`'auto'`（未开启 relay 时开启）、`'always'`（强制开启）或 `'never'`（强制关闭） |
| `relay.enabled` | `false` | 启用本地 relay 路由（`codex-native-relay` adapter、`codex-native-relay` preset 与 relay 版 `subagent_codex`）；默认关闭 |
| `relay.registerSubagentTool` | `true` | `relay.enabled` 时在内存中通过 `ctx.subagents`（`spawn` + relay preset）挂载 `subagent_codex`。不修改任何磁盘 YAML 文件；仅在本进程内存中停用会冲突的 `tool-subagent` 行，并在卸载时恢复 |
| `relay.exposeDirectTools` | `false` | 在 `relay.enabled` 为 `true` 时仍同时暴露六个直接工具（显式 `directTools: 'always'` 或 `'never'` 优先级更高） |
| `relay.waitSliceMs` | `8000` | relay 工具把控制权交还 child loop 以接纳新消息前的有界等待毫秒数（新消息到达会提前唤醒） |
| `relay.maxDepth` | `1` | 传给 `spawn` provider 的 relay `subagent_codex` 委派深度上限 |
| `relay.uncertainBudgetMs` | `90000` | 未确认的 Codex 提交持续对账的最长毫秒数；超时后明确失败该轮且绝不盲目重发 |
| `relay.stateDir` | 未设置 | 可选的宿主可信绝对目录，用于原子状态快照；必须与全部配置工作区及 worker 实际临时可写域隔离。拒绝链接、硬链接状态文件以及被替换的目录或文件。child 具有可验证的公开持久化 backend 时也支持只使用 Session 持久化 |

### 辅助审批

直接工具与 relay 模式均要求 DSH 0.4 的 `auxiliaryModel` 与 `llm` 服务已激活，且辅助模型路由可用。插件在运行时通过 `AuxiliaryModel.bindSlot` 注册 `codex-bridge-approval` 槽位，默认模型选择为 `auxiliary`，因此无需在 `cordis.patch.yml` 中另加槽位行。辅助审批可能调用选定的模型。共享的本地路径与凭据防护、沙箱限制及硬性拒绝规则继续生效，辅助审批不能绕过这些限制。

审查器就绪且可用时，公开的 `approval_mode` 为 `dsh-auxiliary-review`；服务缺失、未激活、损坏或被移除时为 `dsh-auxiliary-unavailable`。审批不可用时明确拒绝请求，不再提供确定性或 granular 审批回退。

服务移除或替换会使旧审查器及待处理审批失效。不可用或损坏状态会一直保留，直到 DSH 响应服务变化重新初始化审查器，或重新加载插件，并成功创建新的可用审查器。失败或被拒绝的审批不会自动重试。

审批早于启动响应到达时，只要其存活 turn 与已接纳任务匹配，仍会执行一次审查。过期或其他 turn 的请求继续拒绝；策略变化、Stop、进程退出及卸载仍会撤销待处理审批。

### 原生可续跑子代理模式（`relay.enabled: true`）

当 `relay.enabled` 为 `true` 时，Host 注册：

- `codex-native-relay` `LlmAdapter`（模型 `codex-relay-v1`）：纯本地确定性适配器，不发任何模型 API 请求；
- `codex-native-relay` Agent preset：只暴露 `codex_relay_step`，只接受委派子代理会话（`origin: subagent`、`delegationDepth >= 1`、具有 `parentSession` 且 preset 匹配）；
- Host broker：每个子代理拥有独立的 Codex app-server 进程与一个绑定的 Codex thread，支持有界等待分片、同线程续跑与权限交集（插件 `sandbox` 与当前 DSH `sandboxPolicy` mode 取更严者，`danger-full-access` 自动降为 `workspace-write`）。

此模式下的 `subagent_codex` 是 **DSH 本地可续跑子代理**（`spawn` provider），而非官方一次性 Codex provider：

- `list_agents`、`send_message`、`interrupt_agent` 以及原生完成通知均按普通本地 DSH 子代理工作；`subagent_codex` 与 relay 子代理进入 DSH 原生 catalog、UI 与控制工具。
- Codex turn 运行期间，lead 新消息通过 `turn/steer`（携带 `expectedTurnId` 与 `clientUserMessageId`）注入当前 turn。若 turn 恰好在 steer 到达前完成，未投递的消息会立即在同一 Codex thread 上开启新 turn 补发，不会丢失。
- RPC 超时或应答丢失绝不盲目重发：broker 按 `clientUserMessageId`（持久化在 Codex `paginated` 历史中）对照服务端 turn/item 历史对账。其他消息的相同文本不能证明本次已送达；历史查询失败或不完整时保持 `uncertain`。若接收 `turn/start` 的 app-server 进程仍可能接受该请求，仅凭历史也不能证明未送达。每次 `turn/start` 前的预写意图都会持久化接收进程的 PID 与精确的 OS 启动身份：Linux `/proc` 启动 tick、归一化为 UTC 并带有对应标记的 macOS/BSD `ps lstart`，或 Windows 进程创建 FILETIME。Windows 身份查询在预写持久化与发送之前完成，发送也会被栅栏限定到已捕获身份的进程。交接、重新加载、子作用域回退到祖先 Host 或冷重启后，必须确认精确的旧进程已经消失，才允许按历史重发；缺少身份的旧版意图同样不会仅凭负向历史重发。进程探测失败或结果不确定，包括与未标明时区的旧版 macOS/BSD `ps` 启动标记不一致时，仍保持 `uncertain`。已明确观察到的退出证据会绑定到当前待确认操作，在历史暂时不可用以及后续探测失败或不确定时继续保留，从而在完整历史之后可释放输入且不重发；清除、替换或丢弃该操作会移除证据，明确观察到进程仍存活时仍会阻止负向历史判定。对账预算耗尽后结束当前 DSH 轮次并明确失败，同时保留未确认提交，供后续继续对账。
- Windows 进程身份查询直接调用内置 .NET 进程 API，并关闭标准输入，避免 PowerShell cmdlet 模块发现与等待输入。每次查询连同管道清理最多等待 15 秒，仅在超时后重试一次。若仍无法证实精确的进程创建 FILETIME，则在预写持久化与发送之前明确失败。
- 取消（工具 signal abort、`interrupt_agent`、浏览器 Stop）会立即触发子代理代次栅栏并中断 Codex turn；取消后仍可在同一 Codex thread 上继续下发新任务。若 Stop 在 `turn/start` 仍准备发送、尚未通过发送守卫时到达，会清除该预写意图并保留已消费的停止输入，后续同一线程的新消息不会被误判为不确定而阻塞；已通过发送守卫的请求仍保持保守对账。
- relay 提问请求自动收到空响应（`{ answers: {} }`），不代选选项或编造人工答案。仅向当前存活请求、turn 和进程投递；投递失败会明确结束当前 relay 调用。直接工具的提问仍需通过 `codex_respond` 提供经校验的人工答案。
- 线程绑定与已处理消息 id 同时保存在原子 `stateDir` 快照和子代理 DSH Session 的插件记录中，恢复时交叉核对。若两处 `threadId` 冲突，或绑定的 Codex rollout 缺失/损坏，会明确报错，绝不静默新建 thread 冒充续跑；不完整或不受支持的快照记录同样按损坏明确失败，不回退为空游标或空绑定，未确认提交的身份信息也必须包含有效的 PID、平台与启动字段。每次执行与恢复后都重新校验权限沙箱。
- 恢复采用最新完整输入状态并保留取消标记，保证明确未送达的消息仍可投递。Stop 会立即将输入 id 保存到独立取消账本，覆盖首次 Codex thread 绑定前、RPC 等待中及 child 锁等待中的场景；停止前已排队的调用也不能继续提交。账本使用 `stateDir/cancellations` 快照与可忽略的 Session 记录（`plugin:dsh-subagent-codex-native/relay-cancellation`）。任一路径完成持久化后，取消指令才具备冷恢复保证；持久化失败会明确报告。新提交必须先成功保存到持久化快照或已刷盘的 Session 记录；两条存储路径均失败时不发送请求。原子快照写入会在改名落盘前 fsync 临时文件，并在重命名后同步父目录（若平台支持）；Windows 等拒绝目录 fsync 的平台仍保证原子替换，但断电后的目录项持久性较弱，真实 I/O 错误会明确报告。重命名前失败会删除部分写入的临时文件，不触碰原目标；重命名后的目录同步失败会在替换已经发生后报告，新文件仍会被跟踪。新建状态子目录（如 `cancellations`）也会在写入报告成功前同步其在父目录中的目录项；真实父目录同步失败会保留待办，使后续写入路径即使发现目录已存在仍会重试同步（Host 交接后仍保留待办），只读检查不会触发或暴露该待办同步错误；拒绝目录同步的平台仍只提供较弱保证。
- 每次操作读取真实 child 当前的本机工作目录与沙箱策略。目录变化后沿同一 Codex thread 跟随新目录；目录变化或权限收紧时，先停止并确认旧任务结束再接纳新工作。策略中断保留尚未投递的新消息，不自动重放旧工作。策略解析失败会明确拒绝执行；策略或 child 生命周期变化会撤销待处理审批。权限放宽时，运行中的旧 turn 仍受入场权限上限约束。
- 仅使用 Session 持久化时，必须经过 child 域公开持久化屏障，再按精确 seq、完整内容和唯一写入证明回读目标记录。普通 flush 监听器或内存 Session 本身不能授权提交。可信快照成功不等待挂起的 Session 镜像。
- Windows 上结束 app-server 时，会先等待 `taskkill /T /F` 完成、失败或达到等待时限，再回退到结束根进程，避免主动先杀根进程破坏子进程枚举；结束确认仍只以实际观察到根进程退出为准。
- 冷恢复先核验服务端最新完整 turn，再展示其真实终态与正文，包括 interrupted 与 failed；历史工具结果、摘要报告和上一轮最终文本不能代替当前结果。完整历史不可用时保留累计对账预算，耗尽后明确失败本次恢复，不冒称 worker 结果。任务正文保留缩进、Tab、连续空格与空行，只去除结构及来源均可确认的 DSH 包装。
- 委派不依赖 lead 选择的执行宿主：Codex 仍在本机运行，使用 child 可用的本机目录。选择远程宿主不会迁移 Codex、凭据或文件系统。挂载会扫描同一注册作用域内的全部冲突行，卸载只恢复仍由本插件持有修改所有权的条目。
- relay 子会话使用固定模型路由。误改模型选择后，会在调用其他模型前明确拒绝执行并提示恢复准确的 relay 路由；选择器本身仍可编辑。relay 子会话也拒绝 DSH 压缩，包括指定独立摘要模型的请求；Codex 自行管理自身历史。
- `relay.enabled: true` 时默认隐藏六个直接工具；设置 `directTools: 'always'` 或 `relay.exposeDirectTools: true` 可同时暴露。
- 重新加载允许新旧插件实例重叠：relay 注册交接给最新实例，旧实例卸载不会移除当前替代实例。若先卸载替代实例，会恢复仍存活的旧 Host；最终卸载恢复仍持有修改所有权的遗留行，全程不写 YAML。卸载会隔离待完成的恢复与持久化，不会记录为用户 Stop 或确认 worker 结果；后续实例重新核验服务端历史。
- 所有权以真实 DSH 注册作用域为边界：根作用域与子作用域的 Host 可共存，共享 adapter 和 preset 注册，并按 child Session 路由到所属 broker。每个作用域保持唯一委派工具，可独立卸载。恢复旧 Host 时，清除结果权威缓存与调用回执，重新读取已持久化输入及待确认操作，核验服务端最新完整 turn 后才返回 worker 结果或接纳新任务。交接前排队的调用不能在恢复后执行；Session abort 处理器接住生命周期拒绝，并报告意外失败。交接前尚未完成的 Stop 保留历史输入的取消 ID，恢复后的新输入仍可正常投递；迟到的 Stop 完成不能改写恢复后的生命周期。
- 首版边界：支持文本任务与 lead→child 消息；暂不支持 Codex 反向调用 DSH 协作工具、Team/workflow 集成、structured output、多模态输入、子代理模型切换及 Codex 内部轨迹 UI 展示。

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

版本范围接受测试与源码比对不能证明真实运行时集成通过。本机尚无 DSH `0.4.0-rc.1` 运行时，使用该真实版本的集成验证仍是发布前待完成的工作；声明的兼容范围保持为 `>=0.4.0-rc.1 <0.5.0-0`。通过 `--dsh` 执行的已安装包检查仅适用于实际传入的版本。
