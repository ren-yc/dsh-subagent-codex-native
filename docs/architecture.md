# Architecture

This document is the maintainer-facing reference for `dsh-subagent-codex-native`. It describes how the plugin bridges DSH to an independent local official Codex CLI `app-server --stdio` process, how direct tools and relay subagents differ, and how durable state and fail-closed recovery work. User-facing setup and workflows live in [README.md](../README.md) and [README.zh.md](../README.zh.md).

## System overview

The plugin has zero npm dependencies and no build step; it uses Node.js built-ins only. Its package name is `dsh-subagent-codex-native`, its Cordis plugin name is `subagent-codex-native`, and it is mounted through the bundle patch at [cordis.patch.yml](../cordis.patch.yml). The code targets DSH `>=0.4.0-rc.1 <0.5.0-0` and standalone Codex CLI `>=0.179.0` (not DSH's bundled legacy Codex), as enforced in [index.cjs](../index.cjs).

Both modes launch Codex via `app-server --stdio` with `Controller.effectiveApprovalPolicy()` fixed to `on-request`. Codex keeps its own native instructions, tools, login, and configuration. The plugin never opens a listening socket, never translates model API payloads, and never injects `baseInstructions`, `developerInstructions`, or `systemPrompt` or replays/edits Codex history. Approval review is a separate side-channel call through DSH's `auxiliaryModel` + `llm` services; it never enters Codex's history. The red-line checks for these boundaries are in [test/contracts.test.cjs](../test/contracts.test.cjs).

| Aspect | Direct tools (`relay.enabled: false`) | Relay subagents (`relay.enabled: true`) |
| --- | --- | --- |
| Entry surface | Six tools registered in `index.cjs`, prefixed by `toolPrefix` (`codex_` by default): `codex_run`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, `codex_status` | `subagent_codex` delegation tool (`spawn` + `codex-native-relay` preset), mounted in memory; child sessions run the deterministic `codex-native-relay` `LlmAdapter` and only the `codex_relay_step` tool |
| DSH session model | Parent DSH agent calls tools directly; `thread_id` is returned to the caller for resumption across calls and restarts | Each child is a continuable DSH local subagent with its own DSH Session, Codex app-server process, and one bound Codex thread |
| Guidance | Codex keeps its native instructions; the six tools never inject `baseInstructions`, `developerInstructions`, or `systemPrompt` | Same boundary; `relay/tools.cjs` only describes the delegation task and `codex_relay_step` polling |
| Conversation admission | Explicit prompts supplied to tool calls | `selectAgentInputs` in [relay/input.cjs](../relay/input.cjs) selects lead/user messages from the child Session; new messages steer the running Codex turn (`turn/steer`) or start a follow-up turn on the same thread |
| Input questions | `item/tool/requestUserInput` surfaces `pending_requests`; caller answers via `codex_respond` with validated answers (exact option labels unless `isOther`, secrets never echoed) | Relay questions receive an automatic `{ answers: {} }` response after live request/turn/process checks; no option choice or fabricated human answer |
| Approval | DSH 0.4 auxiliary-model review via `AuxiliaryModel.bindSlot` (`codex-bridge-approval`), shared guards and hard local denials; unavailable reviewers deny | Same reviewer and guards, shared from the Host `Controller` to each worker `Controller`, plus per-step `RelayPolicy` approval guard |
| Durable state | Codex-managed thread rollouts; plugin keeps no six-tool cursor snapshots | Dual-copy state in [relay/store.cjs](../relay/store.cjs): atomic `stateDir` snapshots and ignorable child Session plugin records, plus an independent cancellation ledger |
| Visibility switch | `directTools: 'auto'` exposes all six; `'always'` / `'never'` override | Six direct tools hidden by default unless `directTools: 'always'` or `relay.exposeDirectTools: true` |

## Component and file map

The direct tools and the relay share the app-server binary configuration, `RelayPolicy` helpers, and the auxiliary reviewer (when relay is enabled), but never share thread state: each relay child has its own `AppServerClient` + `Controller` pair from [relay/worker-runtime.cjs](../relay/worker-runtime.cjs).

| File | Responsibility |
| --- | --- |
| [index.cjs](../index.cjs) | Host plugin entry (`name`, `inject: ['tools']`, `apply`), config validation, `AppServerClient` stdio transport, `Controller` thread/turn state machine, `createAuxiliaryReviewer`, local path and credential guards, server-request approval/question handling, six direct tool definitions, and relay host activation via `applyRelayHost` |
| [cordis.patch.yml](../cordis.patch.yml) | Portable bundle overlay inserting the plugin row with `config: {}`. No auxiliary slot row is needed; `AuxiliaryModel.bindSlot` registers `codex-bridge-approval` at runtime |
| [relay/constants.cjs](../relay/constants.cjs) | Fixed identifiers: `PROVIDER` / `PRESET_ID` = `codex-native-relay`, `SERVICE_NAME` = `codexNativeRelay`, `MODEL` = `codex-relay-v1`, `TOOL_NAME` = `codex_relay_step`, `RELAY_TOOLS_SUBPATH` |
| [relay/host.cjs](../relay/host.cjs) | `normalizeRelayConfig`, `applyRelayHost`, `registerRelayHost`, relay preset definition, `llm/stream` route and compaction guard, serialized ownership handoff between overlapping plugin instances, and in-memory delegation tool mounting |
| [relay/host-registry.cjs](../relay/host-registry.cjs) | `RelayHostRegistry` and `scopeApi`: one Cordis service realm with independent DSH scope layers, shared adapter/preset registration, Session-to-broker routing, active and guard broker lookup, and public `codexNativeRelay` service proxy |
| [relay/adapter.cjs](../relay/adapter.cjs) | `RelayLlmAdapter`: deterministic `LlmAdapter` with zero model API calls, fixed provider/model route enforcement, `codex_relay_step` polling with monotonic `poll`, title-only streams, `yield-turn` handling, and authoritative result matching |
| [relay/identity.cjs](../relay/identity.cjs) | Delegated child header checks (`origin: subagent`, `delegationDepth >= 1`, `parentSession`, matching `agentPreset`) for adapter, broker, and tools |
| [relay/worker-runtime.cjs](../relay/worker-runtime.cjs) | `createWorkerRuntime`: per-child `AppServerClient` + `Controller` pair, sharing only policy helpers and app-server binary config with direct tools, never thread state |
| [relay/tools.cjs](../relay/tools.cjs) | Registers `codex_relay_step` (single tool in the relay preset), `agent/pre-step` route guard, and the human-readable progress line + fenced JSON renderer |
| [relay/mount-tool.cjs](../relay/mount-tool.cjs) | `mountRelaySubagentTool`: mounts `subagent_codex` via `ctx.subagents.startActivation` (`spawn` provider + relay preset), disables conflicting `tool-subagent` rows strictly in memory, reuses an equivalent fixed-route keeper when present, and restores owned rows on unload without writing YAML |
| [relay/broker.cjs](../relay/broker.cjs) | `RelayBroker`: per-child state and lock, worker runtime lifecycle, `step` action loop (wait / steer / start), write-ahead submission intent, reconciliation and cold recovery, cancellation, question draining, retirement tracking, handoff suspend/activate, and disposal fencing |
| [relay/policy.cjs](../relay/policy.cjs) | `RelayPolicy`: resolves the live child's local `workingDirectory` and `sandboxPolicy`, computes permission intersection (`danger-full-access` narrowed to `workspace-write`), detects workspace or policy changes, invalidates authority and approvals, and installs send guards |
| [relay/input.cjs](../relay/input.cjs) | Message selection and text extraction (`selectAgentInputs`, `taskText`), relay tool result parsing (`parseRelayToolResult`), and detection of the latest `codex_relay_step` result |
| [relay/reconcile.cjs](../relay/reconcile.cjs) | `classifyRpcFailure`, `queryRecentTurns`, `reconcileInflightOp`: exact `clientUserMessageId` delivery confirmation and authoritative full-history non-delivery evidence |
| [relay/process-identity.cjs](../relay/process-identity.cjs) | `captureProcessIdentity` / `inspectProcessIdentity`: Linux `/proc` start ticks, macOS/BSD `ps lstart` normalized to UTC (`startTimeKind: ps-lstart-utc`), Windows creation FILETIME via .NET process API with closed stdin, one bounded timeout retry, and conservative `unknown` results |
| [relay/trusted-state-dir.cjs](../relay/trusted-state-dir.cjs) | `TrustedStateDirectory`: validates an absolute host-owned directory outside all worker workspaces and actual temp domains, rejects links/hard links/replacements, and writes atomic snapshots (temp file fsync, rename, parent directory sync where supported) |
| [relay/session-durability.cjs](../relay/session-durability.cjs) | `SessionDurabilityProof`: proves a Session record via public `sessionPersistence` flush plus exact `seq`, `type`, `ignorable`, payload, and unique `proofId` readback, bound to the live child lifecycle and backend identity |
| [relay/store.cjs](../relay/store.cjs) | `RelayStateStore`: snapshot schema/ABI validation, dual-copy cursor and thread binding load/merge, cancellation ledger, atomic writes, `relay-report.json`, and durable submission guard capture |
| `scripts/test.cjs`, `scripts/forbidden-refs.cjs`, `scripts/install-hooks.cjs`, `scripts/install-hooks.ps1`, `scripts/install-hooks.sh` | Isolated test launcher, numbered-reference scanner, and Git hook installers. See [AGENTS.md](../AGENTS.md) |
| `test/*.test.cjs`, `test/helpers.cjs`, `test/mock-app-server.cjs`, `test/session-persistence.cjs`, `test/guard.cjs`, `test/reporter.cjs` | Isolated tests, stdio mock app-server, Session persistence fixtures, subprocess guard, and test reporter. See [Test map](#test-map) |
| `locale/en.json`, `locale/zh.json`, `icon.svg`, `package.json` | Plugin metadata, icon, and package exports / engine range |

## Direct tool request flow

```mermaid
flowchart LR
  Parent[Parent DSH agent] --> Tool[codex_* direct tool]
  Tool --> Ctrl[Controller in index.cjs]
  Ctrl --> Client[AppServerClient stdio]
  Client --> Codex[Local codex app-server]
  Codex -- "server requests" --> Ctrl
  Ctrl --> Guard[Local guards + auxiliary reviewer]
  Guard --> Aux[DSH auxiliaryModel + llm]
  Ctrl --> Parent
```

1. `validateConfig` resolves and confines `workspaceRoots`, validates `sandbox` (`read-only` or `workspace-write`), `toolPrefix`, `extraArgs`, `launcherPrefixArgs`, `networkAccess` (default `true`), `approvalTimeoutMs`, `directTools`, and `relay`. `apply` creates one `AppServerClient` and `Controller` for the six tools; if `relay.enabled` is true, it also calls `applyRelayHost` and shares auxiliary reviewer state with relay workers.
2. A tool call goes through `Controller`: `codex_run` starts a thread (`thread/start`) or loads an existing `thread_id` and starts a turn (`turn/start` with explicit sandbox policy and `networkAccess`), waits up to `wait_seconds` (default 45), and returns `controller.report`. `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, and `codex_status` operate on the same `Controller` thread map and return snapshots with `approval_mode` (`dsh-auxiliary-review` or `dsh-auxiliary-unavailable`).
3. `AppServerClient` monitors `app-server --stdio`, tracks process generations and retirements, and routes server requests to `Controller.handleServerRequest`. Unsupported or reverse directions (for example `item/tool/call`, `mcpServer/elicitation/request`, `attestation/generate`) are declined locally.
4. For `item/tool/requestUserInput`, `Controller` stores the pending request and emits `pending-request`; the caller supplies answers through `codex_respond`. For approval methods, `Controller` applies hard local denials first, then calls `createAuxiliaryReviewer` (bounded by `approvalTimeoutMs`, two global concurrent review reservations, no retry on stream failure), and sends only a plain one-shot accept/decline. Turn termination, policy/generation change, reviewer replacement, service loss, process exit, and plugin disposal revoke pending approvals.

## Relay subagent request flow

```mermaid
flowchart TD
  Lead[Lead DSH agent] --> Spawn[subagent_codex spawn tool]
  Spawn --> Child[Delegated child DSH Session]
  Child --> Preset[codex-native-relay preset]
  Preset --> Step[codex_relay_step]
  Step --> Broker[RelayBroker.step inside child lock]
  Adapter[RelayLlmAdapter deterministic stream] --> Step
  Broker --> Policy[RelayPolicy]
  Broker --> Runtime[Per-child AppServerClient + Controller]
  Runtime --> Codex[Local codex app-server]
  Broker --> Auth[Authority + durable intent]
  Broker --> Store[Dual-copy RelayStateStore]
```

1. `applyRelayHost` registers the `codex-native-relay` `LlmAdapter` (`codex-relay-v1`), the `codex-native-relay` preset (tool allowlist: only `codex_relay_step`), `codex_relay_step` itself, and the Host `codexNativeRelay` service. `mountRelaySubagentTool` mounts `subagent_codex` in memory using `ctx.subagents.startActivation` with `provider: 'spawn'`, `agentPreset`, `agentOptions: { provider, model }`, and `maxDepth` (`relay.maxDepth`, default `1`). Registration scopes are tracked via `@deepseek-ai/dsh-scope` when resolvable; conflicting `tool-subagent` rows are disabled in memory only.
2. `RelayLlmAdapter.stream` verifies the child header via `assertDelegatedChild`, the fixed provider/model route via `assertRelayRoute`, and that the child sees only `codex_relay_step`. Session-title purposes yield a short deterministic title; other auxiliary purposes are rejected. It emits a tool call with a monotonic `poll` integer so DSH's repeat-tool reminder does not misfire during long polling.
3. `codex_relay_step.execute` in [relay/tools.cjs](../relay/tools.cjs) checks `poll` is a positive safe integer, verifies no hidden DSH shell/file tools are visible, and calls `broker.step`. The broker verifies caller/header identity, enters the per-child lock, hydrates durable state, reads live policy, and ensures a dedicated worker runtime.
4. `step` reconciles uncertain or in-flight state, verifies the latest complete server turn on cold recovery, then runs a bounded action loop (at most 12 iterations, at most two `turn/start` attempts per call):
   - If queued `next-turn` user messages exist (for example plain Enter in Web UI), yield the DSH turn so the DSH loop admits them; `waitSlice` also polls the inbox and wakes early on new messages.
   - With an active server turn, steer pending lead input via `turn/steer` with `expectedTurnId` and `clientUserMessageId`; if the turn finished before the steer, unsubmitted input starts a new turn on the same Codex thread.
   - With no active turn, bind `threadId` on first use, start a fresh turn with write-ahead persistence, and await a bounded `relay.waitSliceMs` (default `8000`).
   - `finishStepSnapshot` drains blocking questions with automatic empty answers, then renders `running`, `waitingForInput`, `completed`, `aborted`, or `failed`.
5. `renderRelayResult` in [relay/tools.cjs](../relay/tools.cjs) prepends a concise progress line to the structured JSON result; `parseRelayToolResult` in [relay/input.cjs](../relay/input.cjs) recovers that JSON wrapper even when an answer preview leaves an unclosed fence. `RelayLlmAdapter` accepts a historical result only when its `threadId`, `turnId`, `status`, and `text` match the broker's current authority for the live Session, runtime, controller, generation, and policy epoch.

## Lifecycle, handoff, and scopes

- **Scope ownership.** Root and child-scope Hosts can coexist in one Cordis service realm. `RelayHostRegistry` shares adapter and preset registrations across scopes while routing each child Session to the owning scope's broker; a scope awaiting replacement is reserved and never falls back to an ancestor Host.
- **Reload handoff.** `updateHost` in [relay/host.cjs](../relay/host.cjs) serializes removal and installation so Cordis and DSH never see duplicate registrations. Unloading an older owner cannot remove the active replacement; unloading the replacement first restores a still-live predecessor; final unload restores only rows still owned by this plugin. No YAML is written at mount or unload.
- **Suspension and restoration.** `broker.suspend` increments `lifecycleEpoch`, bumps each child's generation, clears cached authority and call receipts, aborts pending work, and retires runtimes. `activate` inherits pending retirements, carries trusted directory file identities and pending parent-directory syncs across ownership handoff, and forces re-hydration. A restored broker discards cached result authority, reloads persisted inputs and pending operations, and verifies server history before returning a worker result or accepting new work. Calls and abort handlers from before handoff remain fenced.
- **Disposal.** `broker.dispose` fences pending recovery and queued Session persistence so late reads cannot persist cancellation tombstones, replace a newer owner's snapshots, alter disposed state, or certify a worker result. `releaseRuntimeOnly` on `session/disposed` only closes an idle app-server; it never interrupts an active turn unless DSH aborted it.
- **Fixed route and compaction guards.** `llm/stream` and `agent/pre-step` hooks reject model selection changes and DSH compaction (including separate summarization models) for relay child sessions before calling another model; Codex manages its own history.

## Durable state and recovery model

| Mechanism | Location | Purpose |
| --- | --- | --- |
| Thread binding and input cursor | `stateDir/<sessionId>.json` snapshots (schemaVersion `2`, relayAbiVersion `1`) and ignorable Session records `plugin:dsh-subagent-codex-native/relay-state` | Durable `threadId`, `processedIds`, `processedCount`, `cancelledInputIds`, `inflightOp`, `turnsOnThread`, phase, and final result. Both copies are reconciled on load; conflicting `threadId` or same-revision cursors fail closed instead of starting a replacement thread. Incomplete, malformed, or unsupported snapshots fail closed as corrupt. |
| Write-ahead submission intent | `inflightOp` persisted via `persistDurable` before `turn/start` or `turn/steer` RPC | Records `kind`, `clientId`, `text`, `messageIds`, timestamps, expected turn ids, and for `start` the exact receiving app-server `serverProcess` identity. If neither `stateDir` nor a proven Session record persists, no RPC is sent. `captureDurableGuard` fences the actual send to the same durable intent. |
| Process identity | [relay/process-identity.cjs](../relay/process-identity.cjs) | Captures exact OS start identity before write-ahead persistence and send for `start`; the send is fenced to the captured process. Linux uses `/proc/<pid>/stat` start ticks, macOS/BSD uses `ps lstart` normalized to UTC and marked `ps-lstart-utc`, Windows uses creation FILETIME with closed stdin, a 15-second deadline, and one timeout retry. Unproven Windows identity blocks submission before persistence or send. |
| Reconciliation | [relay/reconcile.cjs](../relay/reconcile.cjs), `reconcilePendingState` in [relay/broker.cjs](../relay/broker.cjs) | Confirms exact `clientUserMessageId` from `thread/turns/list` (including summary/local history for positive evidence). For a `steer`, negative proof requires authoritative complete `itemsView=full` history containing the explicitly expected target turn, that target in a terminal state, and complete `clientId` fields on its user messages; it does not require the receiving process to be gone. For a `start`, negative proof additionally requires that the exact receiving process is confirmed gone (or never could accept the start): repeated text, failed/partial/downgraded history, inconclusive process probes, and identity-less legacy start intents remain `uncertain`. Retired transports and positive exit evidence are tracked across handoff, replacement, restoration, reload, and scoped-to-ancestor fallback; a positive `alive` probe still blocks negative history for starts. |
| Reconciliation budget | `relay.uncertainBudgetMs` (default `90000`) | Unresolved submissions keep `uncertain` status without resending; budget expiry fails the DSH turn explicitly while retaining the unresolved operation for later reconciliation. |
| Cancellation ledger | `stateDir/cancellations/<sessionId>.json` and ignorable Session records `plugin:dsh-subagent-codex-native/relay-cancellation` | Stop saves cancelled input ids immediately, including before the first thread binding and while an RPC or child lock is pending. Either durable copy guarantees cold recovery; persistence failures are reported. Pre-stop queued calls cannot submit afterwards, and cancelled input is not re-ignited by negative reconciliation. |
| Trusted snapshot directory | [relay/trusted-state-dir.cjs](../relay/trusted-state-dir.cjs) | `relay.stateDir` must be an absolute host-owned directory outside every configured workspace root and worker temp domain (`TMPDIR`/`TMP`/`TEMP`, `/tmp`). Links, hard-linked state files, and replaced directories or files are rejected. Writes fsync the temp file before rename and sync the parent directory afterwards where supported; Windows-style unsupported directory sync keeps atomic replacement with weaker directory-entry durability, while real I/O errors are reported. A pending parent-directory sync persists across handoff until a later write retries it. |
| Session-only durability | [relay/session-durability.cjs](../relay/session-durability.cjs) | Without `stateDir`, submission requires the child's public `sessionPersistence` flush followed by exact `seq`, payload, `ignorable`, and unique `proofId` readback bound to the live child lifecycle and backend identity. A flush listener or in-memory Session alone cannot authorize a submission; a trusted snapshot succeeds independently of a blocked Session mirror. |
| Cold recovery | `recoverAuthority` in [relay/broker.cjs](../relay/broker.cjs) and `RelayLlmAdapter` | Verifies the latest complete server turn (`itemsView=full`) before displaying terminal status and text, including `interrupted` and `failed`. Old tool results, summary reports, and earlier closing messages cannot stand in for the recovered turn. Task text preserves indentation, tabs, repeated spaces, and blank lines; only metadata-backed DSH message wrapper blocks are removed. |

`relay-report.json` in `stateDir` summarizes known sessions (schemaVersion `2`). On Windows, app-server retirement waits for a `taskkill /T /F` attempt to finish, fail, or exhaust its bounded wait before falling back to killing the root process; retirement still resolves only on an observed root exit.

## Cancellation and fail-closed invariants

- Cancellation from a tool signal abort, `interrupt_agent`, or browser Stop synchronously raises a per-child generation fence and fires `turn/interrupt`; logical state is finalized inside the child lock so late RPC responses cannot overwrite `aborted`. A Stop arriving before the `turn/start` send guard clears the write-ahead intent while keeping the stopped input consumed, so later messages on the same thread proceed normally. Requests that passed the send guard retain conservative reconciliation.
- A Stop waiting on the old Host's child lock cannot cancel fresh input after restoration. Handoff clears lifecycle-local Stop state while retaining historical cancellation ids and reloading durable stop intent; late Stop completion cannot alter the restored lifecycle.
- Relay operations resolve the live child's local workspace and sandbox policy on every step and after recovery. A directory move follows the new directory on the same thread; a move or tighter policy confirms the previous turn stopped before admitting new work, preserves pending messages without replaying previous work, and fails closed on policy resolution errors. A running turn keeps its original permission ceiling when policy is relaxed.
- Relay children see only `codex_relay_step`; if any hidden DSH tool is visible, `step` refuses to run. Delegation is host-independent: selecting a remote host does not move Codex, its credentials, or its filesystem.

## Approval and security boundaries

- Both modes require active DSH 0.4 `auxiliaryModel` and `llm` services with usable `codex-bridge-approval` routing (`AuxiliaryModel.bindSlot`, default model `auxiliary`). The public `approval_mode` is `dsh-auxiliary-review` when ready or `dsh-auxiliary-unavailable` when missing, inactive, broken, or removed. Unavailable, timed-out, or failed reviews explicitly deny with no deterministic or granular fallback and no automatic retry. Service removal or replacement invalidates the old reviewer and pending approvals; availability returns only after reactive reinitialization or plugin reload.
- Hard local denials always apply before and after auxiliary review: permission escalation (`item/permissions/requestApproval`, non-empty `additionalPermissions`, `grantRoot`), workspace and credential path guards, jump/escapes, invalid cwd, missing file-change paths, non-command approval kinds, oversized review payloads, disabled-network metadata requests, and stale process/turn/policy/reviewer generations. Missing or truncated file-change diffs are not a hard local denial; they reach auxiliary review, whose policy instructs it to deny when paths or diffs are missing or truncated. `proposedNetworkPolicyAmendments` is passed as non-binding metadata only; the bridge replies with one-shot accept/decline and applies no persistent network or exec rule.
- Auxiliary reviews can call the configured model; the deterministic relay adapter itself makes no model API calls.

## Intentional non-goals

- No listening ports, local proxy gateway, model API translation, history rewriting, or prompt injection into Codex instructions.
- No reverse Codex-to-DSH collaboration tools (`item/tool/call`), MCP elicitation, Team/workflow integration, structured output, multimodal inputs, per-child model switching, or Codex internal transcript UI.
- Relay covers text prompts and lead-to-child messaging; DSH compaction and persistent network/exec rule grants are rejected.
- Eventual persistence only: writes are durable after the supported fsync/rename and parent-directory sync path completes, with Windows-style weaker directory-entry durability when directory sync is unsupported.

## Test map

`node scripts/test.cjs` (alias `npm test`) copies the repository into an isolated temporary directory outside the standing `/tmp` worker grant, runs `node --check` on all `.cjs` files, and executes `test/*.test.cjs` with a fake API key, no network or listening ports, and no real Codex CLI or account. Optional `--dsh <ABSOLUTE_DSH_INSTALL_DIR>` (repeatable) enables source/range and installed-package contract checks; `--npm <ABSOLUTE_NPM_CLI_JS>` runs an offline `npm pack --dry-run` file-list check. See [README.md](../README.md) for commands and the isolated DSH `0.4.0-rc.1` / `0.4.0-rc.2` validation scope and limits.

| Test file | Coverage |
| --- | --- |
| [test/relay.test.cjs](../test/relay.test.cjs) | Config defaults and validation, `directTools` visibility, relay preset isolation, adapter route/compaction/tool-list guards, broker follow-ups and steering, state restore, mounted delegation tool and in-memory row disabling |
| [test/relay-worker.test.cjs](../test/relay-worker.test.cjs) | Real stdio mock app-server child flows, abort and disposal fencing, inbox wakeup, steer/completion races, lost RPC reconciliation, retirement sharing, corrupt/conflicting state, cold restart, cancellation ledger, and durable-intent failures |
| [test/relay-store.test.cjs](../test/relay-store.test.cjs) | Dual-copy cursor merging and conflict detection, snapshot schema validation, cancellation records and retries, Session-only durability proofs, and `trusted-state-dir` enforcement |
| [test/relay-session-persistence.test.cjs](../test/relay-session-persistence.test.cjs) | Real DSH `jsonl` and `sqlite` Session backend readback proofs when `--dsh` is supplied |
| [test/relay-reconcile.test.cjs](../test/relay-reconcile.test.cjs), [test/relay-broker-recovery.test.cjs](../test/relay-broker-recovery.test.cjs), [test/relay-adapter-recovery.test.cjs](../test/relay-adapter-recovery.test.cjs) | Exact `clientId` evidence, authoritative history limits, retained exit proof, Stop before send guard, cold recovery authority, and budget failure behavior |
| [test/relay-policy.test.cjs](../test/relay-policy.test.cjs), [test/policy.test.cjs](../test/policy.test.cjs) | Live child workspace/policy resolution, permission intersection, send and approval guards, policy interruption, and local guard interaction with auxiliary review |
| [test/relay-questions.test.cjs](../test/relay-questions.test.cjs), [test/relay-input.test.cjs](../test/relay-input.test.cjs) | Automatic empty question answers, write settlement and duplicate guards, rendered JSON wrapper parsing, and whitespace-preserving task text extraction |
| [test/relay-mount.test.cjs](../test/relay-mount.test.cjs), [test/relay-host.test.cjs](../test/relay-host.test.cjs) | Delegation tool mount/unmount and conflicting row ownership, Scope routing, handoff guards, and restoration |
| [test/process-identity.test.cjs](../test/process-identity.test.cjs), [test/retire-process.test.cjs](../test/retire-process.test.cjs), [test/atomic-write.test.cjs](../test/atomic-write.test.cjs) | OS process start tokens, conservative probes, Windows retirement order, and atomic snapshot fsync/parent-sync behavior |
| [test/auxiliary.test.cjs](../test/auxiliary.test.cjs), [test/lifecycle.test.cjs](../test/lifecycle.test.cjs) | Auxiliary approval streaming and service lifecycle, six-tool stdio lifecycle, question validation, and cancellation |
| [test/contracts.test.cjs](../test/contracts.test.cjs), [test/encoding.test.cjs](../test/encoding.test.cjs), [test/forbidden-refs.test.cjs](../test/forbidden-refs.test.cjs), [test/hooks.test.cjs](../test/hooks.test.cjs) | Package exports and red-line scans, UTF-8/LF encoding, forbidden-reference scanner, and hook installers |
