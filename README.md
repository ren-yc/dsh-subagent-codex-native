# dsh-subagent-codex-native

DSH Host 插件，通过本机独立的 Codex CLI `app-server --stdio` 提供可续跑、可交互的原生编程子代理。包名为 `dsh-subagent-codex-native`，插件名为 `subagent-codex-native`。运行时只使用 Node.js 内置模块，无需安装 npm 依赖或构建。

## 运行要求

- Node.js >=22（已在 Node.js 24.18.0 / 26.15.0 验证）。
- 独立官方 Codex CLI >=0.179.0。Windows 推荐直接指定 `codex.exe` 的绝对路径。
- DSH 版本声明为 `>=0.3.0-rc.5 <0.5.0-0`，覆盖本项目的 0.3/0.4 兼容目标。真实 Loader 与 schema 验证已覆盖本机 `0.3.0-rc.5`；另已用 npm 发布的 `0.4.0-rc.2` 真实包完成一次性临时目录集成验证（真实 Cordis 4.3、Loader、LlmRuntime、AuxiliaryModel、槽位行与 FinishReason 流；辅助模型端点为测试适配器）。npm 当前没有正式 `0.4.0` 版本，完整 DSH 0.4 profile 启动尚未实跑。

正常使用时，Codex 保持自身原生指令、工具、登录与配置；任务只收到传入的 prompt，不共享 DSH 主代理的对话上下文。插件不会监听端口、代理或转换模型 API 流量，也不回放或改写 Codex 历史。

## 组合包加载与安装

包通过 `package.json` 的 `dsh.bundle.patch = ./cordis.patch.yml` 提供标准组合包入口。`cordis.patch.yml` 使用包自身名称加载入口，不包含机器绝对路径；默认工作目录为 Host 进程 cwd，默认 `codexBin` 为 `codex`。

可通过 DSH 插件管理器安装本地目录（**Plugins → Add plugin** 选择本项目目录，或由 Host 的 `plugin_manager` 使用 `install_bundle` 指向本目录的绝对路径）。安装会修改 DSH profile，需要明确授权；本工程不自动安装插件或修改 profile。

安装后建议为插件行显式配置 `codexBin` 和 `workspaceRoots`（配置覆盖会替换整个 `config`，需一并列出）：

~~~yaml
- id: dsh-subagent-codex-native
  config:
    codexBin: 'C:\absolute\path\to\codex.exe'
    workspaceRoots:
      - 'E:\absolute\project'
    sandbox: workspace-write
    networkAccess: true
~~~

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `codexBin` | `codex` | 独立新版 CLI 路径；不使用 DSH 内置旧版 Codex |
| `workspaceRoots` | `[process.cwd()]` | 允许的绝对目录，启动时检查存在性并解析 realpath |
| `sandbox` | `workspace-write` | 可选 `read-only` |
| `networkAccess` | `true` | 每次 `turn/start` 显式传入 sandboxPolicy，workspace-write 的 writableRoots 为实际 cwd |
| `approvalTimeoutMs` | `20000` | 一次辅助审批的超时时间，单位毫秒 |
| `toolPrefix` | `codex_` | 六个工具的名称前缀 |

## 工具

| 工具 | 用途 |
| --- | --- |
| `codex_run` | 开新 thread 或用 `thread_id` 继续；支持 cwd、model、effort 和等待时长 |
| `codex_wait` | 等待一个或多个 thread，支持 all/any |
| `codex_steer` | 向正在运行的 turn 追加指令 |
| `codex_interrupt` | 中断当前 turn，保留 thread 供后续继续 |
| `codex_respond` | 用 request_id 回答 pending_requests 中的全部问题 |
| `codex_status` | 查询状态、最近输出、待回答问题和审批模式 |

`codex_run` 默认等待 45 秒后返回快照。返回 `inProgress` 时可继续 wait、steer 或 interrupt；返回 `waitingForInput` 时需按问题 id 提供完整回答。非自由输入的选项题必须使用精确 label；secret 回答不会由插件输出或日志回显。

保存 thread_id 可在重启后继续已持久化的会话；持久化由 Codex 自身管理，不由插件重新拼接历史。仅创建过、尚未产生持久化 turn 的 thread 可能无法恢复。

## 审批与兼容

DSH 0.3 或未提供辅助服务时，使用 Granular 审批与确定性白名单，零 LLM 审批调用，默认拒绝。保留现有结构化工作区文件操作、常见构建/测试和受限 HTTP/HTTPS fetch 支持；拒绝安装依赖、npx、内联脚本、shell 包装/展开/管道/重定向、递归或批量删除、凭据路径、越界操作及权限扩展。

确定性解析拒绝未加引号的 CR/LF 和相邻同类引号（例如 `'a''b'`），避免不同 shell 的解析差异使路径检查失真。存在 `commandActions` 时，外层 `command` 只要含 CR/LF 就拒绝，即使它是合法的多行包装。普通成对引号、空字符串和空格/制表符仍可使用；无 `commandActions` 时，引号内的文字换行保留原行为。

提供并激活 `auxiliaryModel` 与 `llm` 的 DSH 0.4 使用 `on-request`，通过 `codex-bridge-approval` 槽位进行独立的辅助模型审批，默认选择 auxiliary。槽位初始化或解析异常时 fail-closed。审批只发送一次性 accept/decline；网络策略修改建议仅作为非绑定评审数据，不持久化规则。

**仅在 DSH 0.4 且存在对应包时**，可在单独 overlay 中插入以下槽位覆盖行；共享 patch 不启用它：

~~~yaml
- insert:
    - id: auxiliary-model-codex-bridge-approval
      name: '@deepseek-ai/dsh-auxiliary-model/slot'
      config:
        model: auxiliary
        # 也可使用 primary 或 { provider: ..., model: ... }
~~~

## 验证

~~~powershell
# 无需 npm、无需安装依赖：
node scripts/test.cjs
# 使用指定的已安装 DSH 做真实 Loader、注册表、schema 与 manifest 验证：
node scripts/test.cjs --dsh 'C:\absolute\node_modules\@deepseek-ai\dsh'
# 可选：离线检查实际分发文件清单
node scripts/test.cjs --npm 'C:\absolute\node_modules\npm\bin\npm-cli.js'
~~~

`--dsh` 可以重复传入，路径必须指向包名为 `@deepseek-ai/dsh` 的 CLI 包目录。不会安装或启动完整 profile。默认测试不查找用户 profile；未传入 `--dsh` 时，真实 DSH 验证会明确标记为跳过。`npm test` 提供同一启动脚本的别名；本次验收直接调用 Node，避免 npm 启动时读取用户 npm 配置。

测试启动脚本只在系统临时目录创建副本；语法检查、测试工作目录、HOME、CODEX_HOME、DSH_HOME、环境变量和 fixture 全部隔离。父环境不整体继承，只保留启动 Node 所需的系统路径并注入假 API key。测试运行时禁止联网和监听端口，子进程仅允许 Node stdio mock 与清理该 mock 的 taskkill；不会运行真实 Codex、真实模型或使用账号。临时目录在退出时删除。

测试覆盖恢复、跨进程续跑、崩溃、turn/start RPC 失败、failed turn（含完成事件早于启动响应）、终态问答清理、取消归属、问答与 secret、审批、输出去重、白名单正反例、换行/歧义引号、realpath/junction 越界、FinishReason 对象、延迟服务、槽位选择/失败、工具 schema 和红线扫描。辅助取消测试等待一次明确的 decline 及延后评审结束，再检查没有迟到的 accept。仓库内辅助服务 fixture 验证调用契约；真实 DSH 0.4.0-rc.2 服务和槽位配置行另做过一次性临时目录集成验证（未纳入本仓库测试）。静态红线扫描也不是完整安全审计。

## 工程说明

核心仍保留在 `index.cjs`，没有拆分或重写。验收期间对既存命令解析缺陷和早到失败事件作了最小修复；原始备份、兼容收紧与历史复测记录已移至仓库外归档，不随包分发。测试通过仅存在于 VM 内存的访问入口检查内部行为，不给发布入口增加测试导出。`scripts/test.cjs` 负责复制隔离环境，`test/` 使用 Node 内置 test runner；可选打包检查兼容 npm 11 数组和 npm 12 按包名组织的 JSON 报告。

manifest、组合包、自引用加载、locale/icon 与 `engines.dsh` 的字段依据来自本机 DSH 0.3.0-rc.5 随附的 `dsh-doc` 技能、官方包源码与实际校验器：`dsh-agent-preset/skills/dsh-doc/references/{host-plugin,dsh-version,composition-reference}.md`、`dsh-app-boot/src/plugin-compatibility.ts`、`dsh-tools/src/json-schema.ts` 及 Cordis Loader/Include。未添加未经本机规范确认的 DSH 自定义 manifest 字段。

提供英文/中文元数据和原创 SVG 图标，详情页使用 README 回退，省略可选预览图以保持交付体积。插件管理器实际渲染和完整 DSH profile 加载尚未实跑；真实 Codex 仅在隔离环境下完成版本探测、初始化握手与一次最小任务验证，不能替代所有真实登录/沙箱场景。

## License

MIT © 2027 ren-yc. See [LICENSE](LICENSE).
