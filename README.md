# dsh-subagent-codex-native

[![CI](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-subagent-codex-native.svg)](https://www.npmjs.com/package/dsh-subagent-codex-native)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

[简体中文](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/README.zh.md)

DSH Host plugin providing resumable, interactive native coding subagents through an independent local official Codex CLI `app-server --stdio`. Package `dsh-subagent-codex-native`, plugin name `subagent-codex-native`. Zero npm dependencies, no build step, Node.js built-ins only.

For internal component boundaries, data flow, durable state, and recovery invariants, see [Architecture](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/docs/architecture.md).

## Modes

| | Direct tools (default) | Relay subagents (`relay.enabled: true`) |
| --- | --- | --- |
| Surface | Six `codex_*` tools for run, wait, steer, interrupt, question responses, and status | Continuable local `subagent_codex` via `list_agents`, `send_message`, `interrupt_agent`, and native completion notices |
| Codex worker | One shared Host `app-server` client; keep `thread_id` to resume across calls and restarts | One dedicated `app-server` process and one bound Codex thread per child, driven by a deterministic local relay adapter (`codex-relay-v1`) with no model API calls |
| Tool visibility | All six direct tools exposed | Six direct tools hidden by default; enable with `directTools: 'always'` or `relay.exposeDirectTools: true` |
| Questions | Answer via `codex_respond` with validated human answers | Automatic empty response (`{ answers: {} }`); no option choice or fabricated answers |

Both modes use DSH 0.4 auxiliary-model approval with Codex `on-request`: unavailable or failed reviews explicitly deny approval, while local path and credential guards, sandbox limits, and hard denials still apply. Codex keeps its own native instructions, tools, login, and configuration; tasks receive only the prompt and do not share DSH conversation context. No listening ports, history replay or rewrite, or model API traffic proxying. Auxiliary reviews can call their configured model.

## Requirements

- Node.js >=22
- Independent official Codex CLI >=0.179.0 (on Windows, prefer an absolute `codex.exe` path)
- DSH `>=0.4.0-rc.1 <0.5.0-0`

## Installation

Install from npm with the DSH plugin manager: **Plugins → Add plugin** and enter `dsh-subagent-codex-native`, or call the Host `plugin_manager` `install_bundle` with target `dsh-subagent-codex-native`. To install a local checkout instead, use **Plugins → Add plugin** and select this project directory, or pass its absolute directory path to `install_bundle`. Installation modifies the DSH profile and requires explicit authorization; this project does not auto-install or edit profiles.

After installing, configure the plugin row explicitly, since a config override replaces the whole `config` object:

```yaml
- id: dsh-subagent-codex-native
  config:
    codexBin: 'C:\absolute\path\to\codex.exe'
    workspaceRoots:
      - 'E:\absolute\project'
    sandbox: workspace-write
    networkAccess: true
```

## DSH 0.4 migration

Upgrade DSH to `>=0.4.0-rc.1 <0.5.0-0`, activate `auxiliaryModel` and `llm`, and configure usable auxiliary model routing for the `codex-bridge-approval` slot. Verify that `codex_status` reports `approval_mode: dsh-auxiliary-review` before relying on approvals. Actions previously allowed by the local allowlist now require auxiliary review whenever Codex requests approval. DSH 0.3 users must stay on an older compatible plugin release.

## Configuration

### Core

| Field | Default | Description |
| --- | --- | --- |
| `codexBin` | `codex` | Path to the independent official Codex CLI |
| `workspaceRoots` | `[process.cwd()]` | Allowed absolute workspace directories |
| `sandbox` | `workspace-write` | Codex sandbox; `read-only` is also supported |
| `networkAccess` | `true` | Passed explicitly in each `turn/start` sandbox policy |
| `approvalTimeoutMs` | `20000` | Timeout in milliseconds for one auxiliary approval |
| `toolPrefix` | `codex_` | Prefix for the six tool names |

### Approval

Both direct tools and relay mode require active DSH 0.4 `auxiliaryModel` and `llm` services with usable auxiliary model routing. The plugin registers the `codex-bridge-approval` slot at runtime through `AuxiliaryModel.bindSlot`, with `auxiliary` as the default model selection; no separate slot row is needed in `cordis.patch.yml`. Auxiliary reviews can call the selected model. Shared local path and credential guards, sandbox limits, and hard denials continue to apply and cannot be overridden by auxiliary approval.

The public `approval_mode` is `dsh-auxiliary-review` while the reviewer is ready and usable, or `dsh-auxiliary-unavailable` when services are missing, inactive, broken or removed. Unavailable approval requests are explicitly denied; there is no deterministic or granular approval fallback.

Service removal or replacement invalidates the old reviewer and pending approvals. An unavailable or broken reviewer stays unavailable until reactive service reinitialization or a plugin reload creates a fresh usable reviewer. Failed or rejected approvals are never automatically retried.

An approval arriving before the start response is reviewed once when its live turn matches the admitted task. Stale or foreign-turn requests remain denied, and policy changes, Stop, process exit and unload still revoke pending approvals.

### Relay mode

| Field | Default | Description |
| --- | --- | --- |
| `directTools` | `'auto'` | Exposure of the six direct tools: `'auto'` (on unless `relay.enabled`), `'always'`, or `'never'` |
| `relay.enabled` | `false` | Enable the local relay route (`codex-native-relay` adapter, `codex-native-relay` preset, and relay `subagent_codex` tool); disabled by default |
| `relay.registerSubagentTool` | `true` | When `relay.enabled`, mount `subagent_codex` in memory via `ctx.subagents` (`spawn` + the relay preset). Does not edit any YAML file; disables conflicting `tool-subagent` rows that offer `subagent_codex` in memory only and restores them on unload |
| `relay.exposeDirectTools` | `false` | Keep exposing the six direct tools while `relay.enabled` is `true` (`directTools: 'always'` / `'never'` takes precedence) |
| `relay.waitSliceMs` | `8000` | Bounded wait slice in milliseconds before the relay tool returns control to the child loop for message admission (new lead or browser messages wake it early) |
| `relay.maxDepth` | `1` | Delegation depth limit passed to the `spawn` provider for relay `subagent_codex` |
| `relay.uncertainBudgetMs` | `90000` | Maximum time to keep reconciling an unconfirmed Codex submission before failing that turn with a clear message (never blindly resending) |
| `relay.stateDir` | unset | Optional absolute host-owned directory for atomic relay snapshots, outside all configured worker workspaces and the worker's temporary writable areas. Links, hard-linked state files, and replaced directories or files are rejected. Session-only persistence is supported when the child has a verifiable public persistence backend |

When `relay.enabled` is `true`, the host registers the `codex-native-relay` `LlmAdapter` (`codex-relay-v1` model), the `codex-native-relay` agent preset (only `codex_relay_step`, delegated child sessions with `origin: subagent`, `delegationDepth >= 1`, matching `parentSession` and preset), and a host broker. Each child has its own app-server process and bound Codex thread with permission intersection (`sandbox` intersected with the current DSH `sandboxPolicy` mode; `danger-full-access` is narrowed to `workspace-write`).

User-visible relay behavior:

- `subagent_codex` is a **continuable DSH local subagent**, not the one-shot official Codex provider. `list_agents`, `send_message`, `interrupt_agent`, and native completion notices work as for ordinary local DSH subagents.
- New lead messages steer the running turn via `turn/steer` (`expectedTurnId` and `clientUserMessageId`); if the turn finishes just before a steer lands, unsubmitted messages automatically start a new turn on the **same** Codex thread. Plain Enter queued in the Web UI (`next-turn`) yields the current DSH turn so the message is admitted early.
- Relay questions automatically receive `{ answers: {} }` after live request, turn, and process checks; delivery failures end the relay step explicitly. Direct-tool questions still require a validated human answer via `codex_respond`.
- Cancellation (tool signal abort, `interrupt_agent`, browser Stop) raises a per-child generation fence and interrupts the Codex turn; the child can be continued on the same thread. A Stop arriving before `turn/start` passes its send guard clears that write-ahead intent and keeps the stopped input consumed so later messages are not blocked as uncertain; requests past the guard remain conservative.
- Unconfirmed submissions are reconciled against Codex turn history by `clientUserMessageId` and exact receiving-process identity; they are never blindly resent. Timeout or failure to prove delivery or non-delivery keeps the result `uncertain`, and `relay.uncertainBudgetMs` expiry fails that DSH turn while retaining the unresolved submission for later reconciliation.
- Snapshots and child Session plugin records must agree on `threadId` and the input cursor; conflicting records, corrupt or unsupported snapshots, missing or corrupt Codex rollouts, or failed durable writes fail closed instead of starting a replacement thread or sending without durable intent. Stopped inputs are saved in an independent cancellation ledger and never re-ignited; uncancelled input proven undelivered remains eligible for submission.
- Each step reads the live child's local workspace and sandbox policy. A directory move follows the new directory on the same thread; a move or tighter policy confirms the previous turn stopped before admitting new work, preserves pending messages, and does not replay previous work. A running turn keeps its original permission ceiling when policy is relaxed.
- Relay children keep a fixed model route: changing the model selector or invoking DSH compaction (including with a separate summarization model) fails before another model is called. Delegation is independent of the lead's execution host; Codex, its credentials, and its filesystem stay local.
- Reloads transfer registrations to the newest owner, and root/child-scope Hosts coexist with one delegation tool per scope; unloads fence pending recovery and restore owned rows without YAML writes.
- First relay version covers text prompts and lead-to-child messaging; reverse Codex-to-DSH collaboration tools, Team/workflow integration, structured output, multimodal inputs, per-child model switching, and Codex internal transcript UI are intentionally excluded.

Deep durability, recovery, handoff, and safety details are documented in [Architecture](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/docs/architecture.md).

When `relay.enabled` is `false` (default), this plugin does not mount `subagent_codex`. The six direct tools work as documented below and require the same auxiliary approval setup.

## Tools

| Tool | Purpose |
| --- | --- |
| `codex_run` | Start a thread or continue `thread_id`, wait briefly, and return a snapshot |
| `codex_wait` | Wait for one or more threads (`all` or `any`) |
| `codex_steer` | Add instructions to a running turn without interrupting it |
| `codex_interrupt` | Interrupt the current turn while keeping the thread |
| `codex_respond` | Answer a pending request by `request_id`, with answers keyed by question id |
| `codex_status` | Inspect thread status, latest output, pending questions, and `approval_mode`: `dsh-auxiliary-review` (reviewer ready) or `dsh-auxiliary-unavailable` (approval requests denied) |

`codex_run` waits up to 45 seconds (`wait_seconds`) and returns a status snapshot. On `inProgress`, follow up with `codex_wait`, `codex_steer`, or `codex_interrupt`; on `waitingForInput`, answer all questions by id via `codex_respond` (option questions require the exact option label unless `isOther` is true; secret answers are never echoed).

Save `thread_id` to resume a Codex-persisted thread after restart; persistence is managed by Codex, and a thread that never produced a persisted turn may not resume.

## Testing

```sh
node scripts/test.cjs
node scripts/test.cjs --dsh 'C:\absolute\node_modules\@deepseek-ai\dsh'
node scripts/test.cjs --npm 'C:\absolute\node_modules\npm\bin\npm-cli.js'
```

`npm test` is an alias. `--dsh` is repeatable and points to an installed `@deepseek-ai/dsh` package directory; `--npm` runs an offline package-file check. Tests run in an isolated temporary copy with a fake API key, no network or listening ports, and no real Codex CLI or account.

Engine-range acceptance checks and source comparisons alone do not prove actual runtime integration. The test suite was run in isolated temporary installs of DSH `0.4.0-rc.1` and `0.4.0-rc.2` with `--dsh` and `--npm`: both versions passed the full suite, covering real DSH compatibility, tool schema and Loader/YAML integration, JSONL and SQLite Session persistence, and Host scope integration. These tests use an isolated mock Codex app-server and synthetic model/auxiliary fixtures; they do not cover a launched production DSH profile or browser UI, a live Codex CLI or account, or Linux/macOS/Node 22 runtimes. The declared range remains `>=0.4.0-rc.1 <0.5.0-0`; installed-package checks apply only to the version supplied with `--dsh`.
