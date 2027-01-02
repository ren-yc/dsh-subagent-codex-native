# dsh-subagent-codex-native

[![CI](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ren-yc/dsh-subagent-codex-native/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-subagent-codex-native.svg)](https://www.npmjs.com/package/dsh-subagent-codex-native)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)

[简体中文](https://github.com/ren-yc/dsh-subagent-codex-native/blob/master/README.zh.md)

DSH Host plugin providing resumable, interactive native coding subagents through an independent local official Codex CLI `app-server --stdio`. Package `dsh-subagent-codex-native`, plugin name `subagent-codex-native`. Zero npm dependencies, no build step, Node.js built-ins only.

## Requirements

- Node.js >=22
- Independent official Codex CLI >=0.179.0 (on Windows, prefer an absolute `codex.exe` path)
- DSH `>=0.4.0-rc.1 <0.5.0-0`

## Highlights

- Resumable threads: keep `thread_id` to continue a Codex thread across calls and restarts.
- Six tools covering run, wait, steer, interrupt, question responses, and status.
- Approval uses only DSH 0.4 auxiliary-model review with Codex `on-request`; unavailable or failed reviews explicitly deny approval, with local path and credential guards and hard denials still enforced.
- Codex keeps its own native instructions, tools, login, and configuration; tasks only receive the prompt and do not share DSH conversation context.
- No listening ports or history replay or rewrite. The deterministic relay adapter makes no model API calls; the separate auxiliary approval reviewer can call its configured model.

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

| Field | Default | Description |
| --- | --- | --- |
| `codexBin` | `codex` | Path to the independent official Codex CLI |
| `workspaceRoots` | `[process.cwd()]` | Allowed absolute workspace directories |
| `sandbox` | `workspace-write` | Codex sandbox; `read-only` is also supported |
| `networkAccess` | `true` | Passed explicitly in each `turn/start` sandbox policy |
| `approvalTimeoutMs` | `20000` | Timeout in milliseconds for one auxiliary approval |
| `toolPrefix` | `codex_` | Prefix for the six tool names |
| `directTools` | `'auto'` | Exposure of the six direct tools: `'auto'` (on unless `relay.enabled`), `'always'`, or `'never'` |
| `relay.enabled` | `false` | Enable the local relay route (`codex-native-relay` adapter, `codex-native-relay` preset, and relay `subagent_codex` tool); disabled by default |
| `relay.registerSubagentTool` | `true` | When `relay.enabled`, mount `subagent_codex` in memory via `ctx.subagents` (`spawn` + the relay preset). Does not edit any YAML file; disables conflicting `tool-subagent` rows that offer `subagent_codex` in memory only and restores them on unload |
| `relay.exposeDirectTools` | `false` | Keep exposing the six direct tools while `relay.enabled` is `true` (`directTools: 'always'` / `'never'` takes precedence) |
| `relay.waitSliceMs` | `8000` | Bounded wait slice in milliseconds before the relay tool returns control to the child loop for message admission (new lead or browser messages wake it early) |
| `relay.maxDepth` | `1` | Delegation depth limit passed to the `spawn` provider for relay `subagent_codex` |
| `relay.uncertainBudgetMs` | `90000` | Maximum time to keep reconciling an unconfirmed Codex submission before failing that turn with a clear message (never blindly resending) |
| `relay.stateDir` | unset | Optional absolute host-owned directory for atomic relay snapshots, outside all configured worker workspaces and the worker's temporary writable areas. Links, hard-linked state files, and replaced directories or files are rejected. Session-only persistence is supported when the child has a verifiable public persistence backend |

### Auxiliary approval

Both direct tools and relay mode require active DSH 0.4 `auxiliaryModel` and `llm` services with usable auxiliary model routing. The plugin registers the `codex-bridge-approval` slot at runtime through `AuxiliaryModel.bindSlot`, with `auxiliary` as the default model selection; no separate slot row is needed in `cordis.patch.yml`. Auxiliary reviews can call the selected model. Shared local path and credential guards, sandbox limits, and hard denials continue to apply and cannot be overridden by auxiliary approval.

The public `approval_mode` is `dsh-auxiliary-review` while the reviewer is ready and usable, or `dsh-auxiliary-unavailable` when services are missing, inactive, broken or removed. Unavailable approval requests are explicitly denied; there is no deterministic or granular approval fallback.

Service removal or replacement invalidates the old reviewer and pending approvals. An unavailable or broken reviewer stays unavailable until reactive service reinitialization or a plugin reload creates a fresh usable reviewer. Failed or rejected approvals are never automatically retried.

An approval arriving before the start response is reviewed once when its live turn matches the admitted task. Stale or foreign-turn requests remain denied, and policy changes, Stop, process exit and unload still revoke pending approvals.

### Native relay subagent mode (`relay.enabled: true`)

When `relay.enabled` is `true`, the host registers:

- the `codex-native-relay` `LlmAdapter` (`codex-relay-v1` model), a deterministic adapter that performs no model API calls;
- the `codex-native-relay` agent preset, which exposes only `codex_relay_step` and accepts only delegated subagent sessions (`origin: subagent`, `delegationDepth >= 1`, matching `parentSession` and preset);
- a host broker giving each child its own Codex app-server process and one bound Codex thread, with bounded wait slices, same-thread follow-ups and permission intersection (`sandbox` intersected with the current DSH `sandboxPolicy` mode; `danger-full-access` is narrowed to `workspace-write`).

In this mode `subagent_codex` is a **continuable DSH local subagent** (`spawn` provider) rather than the official one-shot Codex provider:

- `list_agents`, `send_message`, `interrupt_agent` and native completion notices work like ordinary local DSH subagents; `subagent_codex` and the relay child stay inside DSH's catalog, UI and control tools.
- While a Codex turn is running, new lead messages steer that turn (`turn/steer` with `expectedTurnId` and `clientUserMessageId`). If the turn finishes just before a steer lands, unsubmitted messages automatically start a new turn on the **same** Codex thread.
- RPC timeouts or lost responses are never blindly retried: the broker reconciles against server turn/item history by `clientUserMessageId` (persisted in Codex's `paginated` history). Identical text from another message does not prove delivery, and unavailable or incomplete history keeps the result `uncertain`. History alone also cannot prove a `turn/start` undelivered while the app-server process that received it may still accept it. Before each `turn/start`, the write-ahead intent persists the receiving app-server's PID and exact OS start identity: Linux `/proc` start ticks, macOS/BSD `ps lstart` normalized to UTC and marked as such, or Windows process creation FILETIME. The Windows identity query completes before write-ahead persistence or send, and the send is fenced to the captured process. After handoff, reload, scoped-to-ancestor Host fallback or a cold restart, history-based resubmission waits until the exact old process is confirmed gone; an identity-less legacy intent is likewise not negatively resubmitted from history alone. Inconclusive or failed process probes, including mismatches with legacy unqualified macOS/BSD `ps` tokens, remain `uncertain`. Positively observed exit evidence is retained for that exact pending operation across temporary history unavailability and later inconclusive or failed process probes, so complete history arriving later can release the input without resending; clearing, replacing or discarding the operation drops the evidence, and an explicitly live process still blocks negative history. When the reconciliation budget expires, the DSH turn fails while retaining the unresolved submission for later reconciliation.
- On Windows, process identity queries call the built-in .NET process API with stdin closed, avoiding PowerShell cmdlet module discovery and open-input waits. Each attempt has a 15-second deadline, including pipe cleanup, and retries once after a timeout. If the exact creation FILETIME still cannot be proven, submission fails before write-ahead persistence or send.
- Cancellations (tool signal abort, `interrupt_agent`, browser Stop) raise a per-child generation fence and interrupt the Codex turn; after cancellation the child can be continued on the same Codex thread. A Stop that arrives while `turn/start` is still preparing, before the send guard admits the request, clears that write-ahead intent while keeping the stopped input consumed, so a later message on the same thread is not blocked as uncertain; requests that passed the send guard keep conservative reconciliation.
- Relay question requests receive an automatic empty response (`{ answers: {} }`), without choosing options or supplying human answers. Delivery is restricted to the current live request, turn and process; failures end the relay step explicitly. Direct-tool questions still require a validated human answer through `codex_respond`.
- Thread bindings and processed message ids are stored both in atomic `stateDir` snapshots and in ignorable plugin records on the child DSH Session, and reconciled on resume. If they disagree on `threadId`, or the bound Codex rollout is missing/corrupt, the relay fails explicitly rather than silently starting a replacement thread. Incomplete or unsupported snapshot records also fail closed as corrupt rather than falling back to empty cursors or bindings, and in-flight submission identities must carry a valid PID, platform and start field. Sandbox permissions are re-checked on every step and after recovery.
- Recovery uses the latest complete input state, including cancelled messages, so rejected submissions remain deliverable. Stop immediately saves input ids in a separate cancellation ledger, including before the first Codex thread is bound and while an RPC or child lock is pending; queued pre-stop calls cannot submit afterwards. The ledger uses `stateDir/cancellations` snapshots and ignorable Session records (`plugin:dsh-subagent-codex-native/relay-cancellation`). Crash recovery is guaranteed after either storage path has persisted the cancellation; persistence failures are reported. New submissions require a durable snapshot or flushed Session record; if both storage paths fail, no submission is sent. Atomic snapshot writes fsync the temporary file before rename and the parent directory afterwards where supported; platforms such as Windows that refuse directory fsync retain atomic replacement but provide weaker directory-entry durability across power loss, while real I/O errors are reported. Pre-rename failures remove the partial temporary file without touching the previous target; post-rename directory-sync failures are reported after replacement, and the new file remains tracked. A newly created state subdirectory such as `cancellations` also syncs its own entry in the parent directory before the write reports success; a real parent-sync failure stays pending so a later write path retries the sync even though the directory already exists, including across Host handoff, while read-only checks neither surface nor retry it and platforms rejecting directory sync keep the weaker guarantee.
- Each operation reads the live child's current local workspace and sandbox policy. A directory move follows the new directory on the same Codex thread; a move or tighter policy stops and confirms the previous turn before admitting new work. Policy interruption preserves pending messages and does not replay previous work. Policy resolution failures fail closed, and pending approvals are revoked when their policy or child lifecycle changes. A running turn keeps its original permission ceiling when policy is relaxed.
- Session-only durability requires the child's public persistence barrier followed by an exact sequence and payload readback, including a unique write proof. A flush listener or an in-memory Session alone cannot authorize a submission. A trusted snapshot succeeds independently of a blocked Session mirror.
- Windows app-server retirement waits for a `taskkill /T /F` attempt to finish, fail or exhaust its bounded wait before falling back to killing the root process, rather than killing the root first and breaking child enumeration; retirement still resolves only on an observed root exit.
- Cold recovery verifies the latest complete server turn before displaying its terminal status and text, including interrupted or failed turns. Old tool results, summary reports and earlier closing messages cannot stand in for the recovered turn. Unavailable full history retains the reconciliation budget; expiry fails the recovery operation without claiming a worker result. Task text preserves indentation, tabs, repeated spaces and blank lines; only structurally identified DSH message wrappers are removed.
- Delegation is independent of the lead's selected execution host: Codex still runs locally, using the child's available local directory. Selecting a remote host does not move Codex, its credentials or its filesystem. Mounting scans all conflicting rows in the same registration scope and restores only changes still owned by this plugin when it unloads.
- Each relay child has a fixed model route. If its model selector is changed, execution fails before another model is called and explains how to restore the configured relay route. DSH compaction is rejected for relay children, including requests using a separate summarization model; Codex manages its own history. The selector itself remains editable.
- With `relay.enabled: true` the six direct tools are hidden by default; set `directTools: 'always'` or `relay.exposeDirectTools: true` to expose them alongside the relay.
- Reloading can overlap plugin instances: relay registrations transfer to the newest owner, and unloading an older instance cannot remove the active replacement. Unloading the replacement first restores a still-live Host owner; final unload restores the owned legacy rows without YAML writes. Unload fences pending recovery and persistence without recording a user Stop or certifying a worker result; the next owner re-verifies server history.
- Ownership follows the actual DSH registration scope: root and child-scope Hosts coexist, share adapter and preset registrations, and route each child Session to its owning broker. Each scope keeps one delegation tool and unloads independently. A restored Host discards cached result authority and call receipts, reloads persisted inputs and pending operations, and verifies the latest complete server turn before returning a worker result or accepting fresh work. Calls queued before handoff cannot execute after restoration; Session abort handlers observe lifecycle rejections and report unexpected failures. A Stop pending before handoff retains its historical cancellation IDs while fresh inputs after restoration remain deliverable; late Stop completion cannot alter the restored lifecycle.
- Scope of the first relay version: text prompts and lead-to-child messaging. Reverse Codex-to-DSH collaboration tools, Team/workflow integration, structured output, multimodal inputs, model switching per child, and Codex internal transcript display are intentionally not included.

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

Engine-range acceptance checks and source comparisons do not prove actual runtime integration. DSH `0.4.0-rc.1` is not locally available, so integration with that actual runtime remains outstanding validation before publishing; the declared range remains `>=0.4.0-rc.1 <0.5.0-0`. Installed-package checks apply only to the version supplied with `--dsh`.
