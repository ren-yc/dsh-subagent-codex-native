# dsh-subagent-codex-native

[![CI](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-subagent-codex-native.svg)](https://www.npmjs.com/package/dsh-subagent-codex-native)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

[English](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/README.md)

DSH Host 插件，通过本机独立的官方 Codex CLI `app-server --stdio` 提供可续跑、可交互的原生编程子代理。包名为 `dsh-subagent-codex-native`，插件名为 `subagent-codex-native`。零 npm 依赖，无需构建，仅使用 Node.js 内置模块。

## 运行要求

- Node.js >=22
- 独立官方 Codex CLI >=0.179.0（Windows 推荐指定 `codex.exe` 的绝对路径）
- DSH `>=0.3.0-rc.5 <0.5.0-0`

## 亮点

- 可续跑线程：保存 `thread_id`，可在多次调用及重启后继续同一 Codex 线程。
- 六个工具覆盖启动、等待、追加指令、中断、回答提问与状态查询。
- 审批随宿主环境适配：DSH 0.3 或未提供辅助服务时使用确定性白名单，零 LLM 审批调用、默认拒绝；DSH 0.4 且 `auxiliaryModel` 与 `llm` 服务激活时采用 on-request 辅助审批，异常时 fail-closed。
- Codex 保持自身原生指令、工具、登录与配置；任务只收到传入的 prompt，不共享 DSH 对话上下文。
- 不监听端口，不代理或转换模型 API 流量，不回放或改写历史。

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

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `codexBin` | `codex` | 独立官方 Codex CLI 路径 |
| `workspaceRoots` | `[process.cwd()]` | 允许的工作区绝对目录 |
| `sandbox` | `workspace-write` | Codex 沙箱，可选 `read-only` |
| `networkAccess` | `true` | 在每次 `turn/start` 的 sandboxPolicy 中显式传入 |
| `approvalTimeoutMs` | `20000` | 一次辅助审批的超时时间（毫秒） |
| `toolPrefix` | `codex_` | 六个工具的名称前缀 |
| `relay.enabled` | `false` | 启用实验性本地 relay 路由（`codex-native-relay` adapter 与 `codex-native-relay` preset）；默认关闭 |
| `relay.waitSliceMs` | `2000` | relay 工具把控制权交还 child loop 以接纳新消息前的有界等待毫秒数 |
| `relay.stateDir` | 未设置 | relay 状态快照与线程绑定恢复的可选绝对目录 |

当 `relay.enabled` 为 `true` 时，Host 注册 `codex-native-relay` `LlmAdapter`（模型 `codex-relay-v1`）、`codex-native-relay` Agent preset，以及为每个 child 绑定独立 Codex thread 的 Host broker（按需启动 app-server）。该 preset 只暴露 `codex_relay_step`，且只绑定委派子代理会话（`origin: subagent`、深度不小于 1、preset 匹配）。原型期间默认 bundle patch 不声明 `subagent_codex`；如需在隔离测试 profile 中试用，可挂载 `provider: spawn`、`agentPreset: codex-native-relay`、`agentOptions: { provider: codex-native-relay, model: codex-relay-v1 }` 的 `tool-subagent` row。上述六个 `codex_native_*` 工具仍是受支持的接口。

## 工具

| 工具 | 用途 |
| --- | --- |
| `codex_run` | 新建线程或按 `thread_id` 续跑，等待后返回快照 |
| `codex_wait` | 等待一个或多个线程，支持 `all` / `any` |
| `codex_steer` | 向运行中的 turn 追加指令而不中断 |
| `codex_interrupt` | 中断当前 turn，保留线程供后续继续 |
| `codex_respond` | 按 `request_id` 回答待回答请求，答案按问题 id 提供 |
| `codex_status` | 查询线程状态、最近输出、待回答问题和审批模式 |

`codex_run` 默认等待 45 秒（`wait_seconds`）后返回状态快照。返回 `inProgress` 时可继续 `codex_wait`、`codex_steer` 或 `codex_interrupt`；返回 `waitingForInput` 时需通过 `codex_respond` 按 id 提供完整回答（选项题必须使用精确 label，`isOther` 为 true 时除外；secret 回答不会回显）。保存 `thread_id` 可在重启后继续已持久化的线程；持久化由 Codex 自身管理，尚未产生持久化 turn 的线程可能无法恢复。

## 测试

```sh
node scripts/test.cjs
node scripts/test.cjs --dsh 'C:\absolute\node_modules\@deepseek-ai\dsh'
node scripts/test.cjs --npm 'C:\absolute\node_modules\npm\bin\npm-cli.js'
```

`npm test` 是同一脚本的别名。`--dsh` 可重复传入，指向已安装的 `@deepseek-ai/dsh` 包目录；`--npm` 执行离线包文件检查。测试在隔离的临时副本中运行，使用假 API key，不联网、不监听端口，也不运行真实 Codex 或使用账号。
