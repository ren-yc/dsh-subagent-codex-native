# dsh-subagent-codex-native

[![CI](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-subagent-codex-native.svg)](https://www.npmjs.com/package/dsh-subagent-codex-native)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

[简体中文](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/README.zh.md)

DSH Host plugin providing resumable, interactive native coding subagents through an independent local official Codex CLI `app-server --stdio`. Package `dsh-subagent-codex-native`, plugin name `subagent-codex-native`. Zero npm dependencies, no build step, Node.js built-ins only.

## Requirements

- Node.js >=22
- Independent official Codex CLI >=0.179.0 (on Windows, prefer an absolute `codex.exe` path)
- DSH `>=0.3.0-rc.5 <0.5.0-0`

## Highlights

- Resumable threads: keep `thread_id` to continue a Codex thread across calls and restarts.
- Six tools covering run, wait, steer, interrupt, question responses, and status.
- Approval adapts to the host: on DSH 0.3 or without auxiliary services, a deterministic allowlist makes zero LLM approval calls and defaults to deny; on DSH 0.4 with active `auxiliaryModel` and `llm`, on-request auxiliary review applies and fails closed.
- Codex keeps its own native instructions, tools, login, and configuration; tasks only receive the prompt and do not share DSH conversation context.
- No listening ports, no proxy or model API traffic, no history replay or rewrite.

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

## Configuration

| Field | Default | Description |
| --- | --- | --- |
| `codexBin` | `codex` | Path to the independent official Codex CLI |
| `workspaceRoots` | `[process.cwd()]` | Allowed absolute workspace directories |
| `sandbox` | `workspace-write` | Codex sandbox; `read-only` is also supported |
| `networkAccess` | `true` | Passed explicitly in each `turn/start` sandbox policy |
| `approvalTimeoutMs` | `20000` | Timeout in milliseconds for one auxiliary approval |
| `toolPrefix` | `codex_` | Prefix for the six tool names |
| `relay.enabled` | `false` | Enable the experimental local relay route (`codex-native-relay` adapter and `codex-native-relay` preset); disabled by default |
| `relay.waitSliceMs` | `2000` | Bounded wait slice in milliseconds before the relay tool returns control to the child loop for message admission |
| `relay.stateDir` | unset | Optional absolute directory for relay state snapshots and thread binding recovery |

When `relay.enabled` is `true`, the host registers the `codex-native-relay` `LlmAdapter` (`codex-relay-v1` model), the `codex-native-relay` agent preset, and a host broker that owns a dedicated Codex app-server per child thread. The preset exposes only `codex_relay_step` and binds only delegated subagent sessions (`origin: subagent`, depth >= 1, matching preset). `subagent_codex` itself is not declared by the default bundle patch while the relay is in prototype; mount a `tool-subagent` row with `provider: spawn`, `agentPreset: codex-native-relay` and `agentOptions: { provider: codex-native-relay, model: codex-relay-v1 }` in an isolated test profile to exercise it. The six `codex_native_*` tools above remain the supported interface.

## Tools

| Tool | Purpose |
| --- | --- |
| `codex_run` | Start a thread or continue `thread_id`, wait briefly, and return a snapshot |
| `codex_wait` | Wait for one or more threads (`all` or `any`) |
| `codex_steer` | Add instructions to a running turn without interrupting it |
| `codex_interrupt` | Interrupt the current turn while keeping the thread |
| `codex_respond` | Answer a pending request by `request_id`, with answers keyed by question id |
| `codex_status` | Inspect thread status, latest output, pending questions, and approval mode |

`codex_run` waits up to 45 seconds (`wait_seconds`) and returns a status snapshot. On `inProgress`, follow up with `codex_wait`, `codex_steer`, or `codex_interrupt`; on `waitingForInput`, answer all questions by id via `codex_respond` (option questions require the exact option label unless `isOther` is true; secret answers are never echoed).

Save `thread_id` to resume a Codex-persisted thread after restart; persistence is managed by Codex, and a thread that never produced a persisted turn may not resume.

## Testing

```sh
node scripts/test.cjs
node scripts/test.cjs --dsh 'C:\absolute\node_modules\@deepseek-ai\dsh'
node scripts/test.cjs --npm 'C:\absolute\node_modules\npm\bin\npm-cli.js'
```

`npm test` is an alias. `--dsh` is repeatable and points to an installed `@deepseek-ai/dsh` package directory; `--npm` runs an offline package-file check. Tests run in an isolated temporary copy with a fake API key, no network or listening ports, and no real Codex CLI or account.
