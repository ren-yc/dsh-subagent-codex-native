# AGENTS.md

本文件为本仓库的 AI 编码助手提供协作规范。开始任务前先读本文件，并查看 `README.md`、`README.zh.md`、`CHANGELOG.md` 与 `package.json`。本仓库是零依赖 Node.js DSH Host 插件，测试与脚本只使用 Node 内置模块。

## 常用命令

```sh
# 运行完整测试（可选传入已安装的 DSH 与 npm CLI 路径）
node scripts/test.cjs
node scripts/test.cjs --dsh <DSH_INSTALL_DIR> --npm <NPM_CLI_JS>

# 编号引用扫描
node scripts/forbidden-refs.cjs
node scripts/forbidden-refs.cjs --tree
node scripts/forbidden-refs.cjs --message-file <COMMIT_MSG_FILE>

# 空白与提交前检查
git diff --check
git diff --cached --check
git diff --check 4b825dc642cb6eb9a060e54bf8d69288fbee4904..HEAD
git status --short
git ls-files --others --exclude-standard

# 安装本地 Git 钩子（克隆后执行一次）
powershell -ExecutionPolicy Bypass -File scripts/install-hooks.ps1
node scripts/install-hooks.cjs
```

## AI 协作规范

### 提交前质量门禁

- 运行 `node scripts/test.cjs`；涉及 DSH 交互时同时运行带 `--dsh` 与 `--npm` 的版本。
- 运行 `node scripts/forbidden-refs.cjs --tree`，并确认暂存区扫描通过。
- 运行 `git diff --check`、`git diff --cached --check` 与空树范围检查。
- 提交前检查 `git status --short` 与 `git ls-files --others --exclude-standard`，不得提交临时文件、日志、缓存或本地计划文件。
- 新增功能或行为变化必须补充或更新测试；不要为了快速完成而跳过门禁，失败必须先修复。
- 本地 Git 钩子由 `scripts/install-hooks.ps1` 或 `scripts/install-hooks.sh` 安装；钩子找不到 Node 时拒绝提交，不静默跳过。
- 安装器只替换自己写入的钩子（含旧版正文）；遇到外来钩子默认拒绝覆盖，需显式传入 `--force`，替换前会保留带唯一后缀的备份。钩子目录的物理目标（含链接或联接点解析后）位于仓库 Git 目录之外时会给出共享目录警告。

### 提交信息

- 使用 Conventional Commits；type 与 scope 用英文，subject 用中文，描述行为变化而不是实现流水账。
- 破坏性变更在 type/scope 后加 `!`，并在正文写明迁移方式。
- 提交信息不得包含编号引用、外部计划文件名或流水号批次。

### 禁止编号引用

- 代码注释、文档、测试文档串与提交信息不得写入指向仓库外一次性材料的条目号、章节指针、计划产物路径或流水号批次。
- 典型形态包括：大写字母码加数字的条目号、中文方括号包裹的编号、归因词后跟编号、章节符号后跟数字、本地计划文件名等。
- 替代写法：写清原因、失败模式与仓库内可搜索的回归位置（测试函数名、用例名或文件名）。
- 确需保留某个编号时，在同一行写 `allow-plan-ref` 并说明理由。
- 扫描器为 `scripts/forbidden-refs.cjs`：默认扫描暂存区，`--tree` 扫描全量跟踪文件，`--message-file` 扫描提交信息；退出码 0 表示干净，1 表示命中，2 表示扫描未执行并应拒绝放行。提交信息按 Git 的 `core.commentChar`/`core.commentString` 与 `commit.cleanup`/`GIT_EDITOR=:` 语义清理；普通标识符 `of` 仅在 `for (... of ...)` 头部按关键字处理。`core.commentChar=auto` 的模板前缀推断仅为普通输入的保守启发式；若生成注释被删除且正文完整仿写模板签名，仅凭消息文本无法区分，需要无歧义清理时应显式配置注释前缀。
- 扫描面：`.cjs`、`.js`、`.mjs` 的注释，`.md` 的正文（跳过围栏代码块），`.yml`、`.yaml`、`.toml`、`.ps1`、`.sh` 与 `.editorconfig` 的注释行，以及提交信息。

### 临时文件与一次性产物

- 本地计划文件、审查报告、探针目录等一次性产物必须写在仓库工作区之外，例如系统临时目录或用户主目录。
- 禁止提交 `tmp_*`、`*.log`、`*.tmp`、`*.bak` 或调试脚本。
- 提交前使用 `git status --short` 与 `git ls-files --others --exclude-standard` 核对未跟踪文件。

### 文本编码与文档

- 仓库文本文件使用 UTF-8（无 BOM）与 LF 换行；`.editorconfig` 与 `.gitattributes` 约定编码与行尾。
- 行为变化同步更新 `CHANGELOG.md` 的 `[Unreleased]` 段；用户可见说明同步更新 `README.md` 与 `README.zh.md`。
- 文档结论先行、标题用名词短语、中文段落懒换行；命令块标注语言，占位符用尖括号形态。
- 测试与注释引用仓库内可搜索的名字（测试名、函数名、文件名），不引用仓库外一次性材料。

### 完成后的 review 与提交信息

- 提交前 review：改动是否最小、是否引入无关文件、测试与文档是否同步、是否遗漏回归测试。
- 向用户给出推荐的 Conventional Commits 提交信息，并说明测试与扫描结果。

## 仓库结构

- `index.cjs`：Host 插件入口、现有 Codex 工具与审批逻辑。
- `relay/`：确定性 `LlmAdapter`、Host broker、relay preset 工具与常量。
- `test/`：隔离测试；`scripts/`：测试与开发脚本。
- 架构、组件边界与行为以 `docs/architecture.md`、`README.md`、`README.zh.md`、`CHANGELOG.md` 及源码注释为准；本文件只承载协作规则与命令。
