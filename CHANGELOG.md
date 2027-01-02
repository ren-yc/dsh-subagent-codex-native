# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- Optional local relay mode (`relay.enabled: true`): deterministic `codex-native-relay` LLM adapter, `codex-native-relay` agent preset with only `codex_relay_step`, and a host broker giving each delegated child its own Codex app-server process and bound Codex thread with permission intersection. Disabled by default.
- Relay mode mounts `subagent_codex` in memory (via `spawn` + relay preset) without modifying profile YAML files, keeping `subagent_codex` unique against conflicting `tool-subagent` rows and restoring them on unload (`relay.registerSubagentTool`, default `true`).
- Six-tool exposure switch `directTools` (`auto` / `always` / `never`) and `relay.exposeDirectTools`: in relay mode the six direct tools are hidden by default and can be exposed by configuration.
- Relay polling passes a monotonic `poll` parameter so DSH's repeat-tool reminder never misfires during long Codex turns, and renders a concise human-readable progress summary above the structured JSON result.
- Plain Enter (queued `next-turn` input) typed into a relay child's Web UI session now interrupts the polling slice and yields the current DSH turn so the message is steered into the running Codex worker without waiting for it to finish.
- Durable thread binding and message dedup via both atomic `stateDir` snapshots and ignorable Session plugin records (`plugin:dsh-subagent-codex-native/relay-state`), with conflict detection that fails closed instead of starting a replacement thread.

### Changed

- **Breaking:** Require DSH `>=0.4.0-rc.1 <0.5.0-0`. Upgrade DSH, activate `auxiliaryModel` and `llm`, configure usable routing for the runtime-registered `codex-bridge-approval` slot, and verify `dsh-auxiliary-review` through `codex_status`. DSH 0.3 users must stay on an older compatible plugin release. Actual DSH `0.4.0-rc.1` runtime integration remains outstanding validation before publishing; range acceptance checks and source comparisons do not establish runtime compatibility.
- **Breaking:** Direct tools and relay mode use only Codex `on-request` auxiliary-model approval. Requests fail closed when review is unavailable or fails; shared local path and credential guards, sandbox limits, and hard denials remain enforced. Previously locally allowlisted actions now require auxiliary review whenever Codex asks for approval. Auxiliary reviews can make model calls even though the relay adapter is deterministic.
- Approval status is `dsh-auxiliary-review` for a ready, usable reviewer and `dsh-auxiliary-unavailable` for missing, inactive, broken or removed auxiliary services. Service removal or replacement invalidates the old reviewer and pending approvals; availability returns only after reactive service reinitialization or plugin reload creates a usable reviewer. Failed or rejected approvals are not automatically retried.

### Removed

- **Breaking:** DSH 0.3 adaptation and the deterministic/granular approval fallback. Missing or broken auxiliary services explicitly deny approval instead of using a local allowlist.

### Fixed

- Relay tool results recover the renderer's trailing JSON wrapper even when a long untagged or `json` code block inside the answer leaves the 160-character preview with an unclosed fence, so completed answers are no longer polled repeatedly as `unknown`.
- A timed-out `turn/start` stays `uncertain` while the app-server process that received it is still live; negative history alone no longer proves non-delivery and triggers a duplicate submission. Process retirement requires an observed exit, and unconfirmed retirement propagates across handoff, replacement, restoration, reload and scoped-to-ancestor Host fallback so history-based resubmission waits until termination is confirmed. Handoff waits only a bounded interval, and unresolved operations still fail explicitly at the reconciliation budget.
- Snapshot recovery validates schema and ABI versions, thread binding consistency, seedless unbound state, cursor fields, phase, timestamps and complete in-flight submission fields needed for reconciliation and cursor rollback; incomplete or unsupported snapshots fail closed as corrupt. Failed atomic writes remove their partial temporary file without touching the previous target.
- Host handoff keeps relay-child route guards active for ordinary models, compaction and `agent/pre-step` even when no active broker owns the scope; transient scope API import failures no longer stay cached forever, and a first thread response arriving after handoff cannot bind the retired Host.
- A failed conflicting-row restoration during delegation unmount no longer leaves a permanently rejected cleanup promise that poisons later mounts in the same scope; a replacement mount whose predecessor cleanup fails still releases its own fibers and ownership before reporting the error.
- The forbidden-reference scanner handles postfix `++`/`--`, keyword property names after `.`/`?.`, Markdown fence length and character rules, `--tree` scans from subdirectories, and Git commit-message cleanup: it honors the `GIT_EDITOR=:` non-editor hook environment, retains direct `#` lines and post-scissors content, and truncates after scissors only for explicit edited `scissors` cleanup.
- The hook installer refuses to replace hooks it did not write unless `--force` is passed, backs up replaced hooks, and warns when the physical hooks destination (including through links or junctions) lies outside the repository Git directory. The test launcher no longer falls back to `/tmp` and includes `CHANGELOG.md`, `package-lock.json` and `.github` in encoding checks.
- A Stop waiting on the old Host's child lock cannot cancel fresh input after that Host is restored. Handoff clears lifecycle-local Stop state while retaining historical cancellation IDs and reloading durable stop intent; late Stop completion and persistence failures cannot alter the restored lifecycle. Covered with persisted Session records in both Session-only and dual storage.
- Overlapping relay plugin instances hand off their service, adapter, preset and unique delegation tool registrations safely. Unloading an older owner cannot remove the active replacement; unloading the replacement first restores a still-live Host owner, and final unload restores the owned legacy rows without YAML writes.
- Root and child-scope Hosts coexist within the same service realm, with shared adapter and preset registrations and Session routing to each owning scope. A matching scope awaiting replacement never falls back to an ancestor Host; child tool and adapter calls reject until the replacement activates. A restored Host invalidates cached authority and call receipts, reloads persisted cursors and pending operations, and verifies current server history. Calls and late abort signals from before handoff remain fenced after restoration. The public relay service retains broker access during handoff, and Session abort listeners observe lifecycle rejections while reporting unexpected failures.
- The first new inbox message at the waiting cursor wakes a relay polling slice immediately rather than waiting for the full interval; duplicate wake signals share one timer and settled waiters release their timers and listeners.
- Plugin disposal fences pending cold recovery and queued Session persistence. Late reads cannot persist cancellation tombstones, replace a newer owner's snapshots, alter disposed state or certify a worker result. Replacement recovery still verifies the latest authoritative server turn.
- Valid approval requests arriving before the start response reach auxiliary review once when the notified live turn matches the already-sent task admission. Stale or foreign turns remain denied, and policy, generation, process, lifetime and reviewer revocation checks remain enforced.
- Relay questions now receive an explicit automatic empty response after live request, turn and process checks, without fabricating option choices or human answers. Automatic and manual question replies await stdio write completion and recheck lifecycle state before removing the request. Cancelled or timed-out replies retain their duplicate-answer guard until the queued write settles; late successful writes cannot be answered again or duplicated by terminal cleanup. Delivery failures terminate the relay step instead of leaving the child polling for input; manual `codex_respond` retains its answer validation.
- Relay operations now resolve the live child's current workspace and sandbox policy, fail closed on policy errors, and confirm the old turn stopped before following a moved directory or tighter permissions on the same thread. Submission and approval guards recheck policy across asynchronous work; relaxed permissions cannot enlarge an existing turn's approval ceiling.
- Relay snapshots require a trusted host directory outside worker workspaces and temporary grants; links, hard-linked files and directory or file replacement are rejected before recovery. Session-only submissions and cancellation ledgers use the child's public persistence barrier and exact record readback rather than ordinary flush listeners.
- Cold recovery verifies the latest complete server turn and keeps its status and output together; historical adapter tool results, summary reports and earlier closing text cannot bypass recovery or turn interrupted work into a completed result. Recovery budgets survive summary reconciliation, and current budget failures terminate adapter polling without certifying unverified worker output.
- Relay task text preserves whitespace and literal wrapper-like content, removing only metadata-backed DSH message wrapper blocks.
- Delegation mounting examines every row in its registration scope before choosing an equivalent fixed-route keeper, handles concurrent cleanup and external row updates, and declares host independence so a remote lead selection can still delegate to the local Codex worker.
- Stop persists an independent cancellation ledger before the first thread binding or a pending RPC completes; pre-stop queued calls cannot submit after the child lock is released, and distinct stopped DSH turns each retain their cancelled inputs.
- Recovery no longer writes stale snapshot cursors before reading the newer Session state. Durable-record deduplication follows the live Session object, and a successful atomic snapshot does not wait for a blocked Session flush.
- Stop discovers an active server turn even when a lost start response left the local turn id stale; expired stop confirmations cannot interrupt subsequently admitted work.
- Relay child model changes are rejected before another model is called, with the configured route shown for recovery; DSH compaction is also blocked for relay children when a separate summarization model is selected.
- Relay poll arguments now use only DSH-supported JSON Schema keywords, with optional positive safe integers checked at execution.
- Recovery selects a complete versioned input cursor instead of merging withdrawn message ids, persists cancellation markers, and retries failed Session writes without prematurely deduplicating them. New submissions stop if neither durable storage path succeeds.
- Reconciliation requires exact client message identity for delivery confirmation and authoritative complete history for non-delivery evidence; repeated text, failed history queries, partial history and explicitly downgraded full responses cannot trigger a blind resend. Budget expiry retains the unresolved submission.
- Cancellation during a pending durable write or a late RPC response cannot submit new work or overwrite the cancelled generation.
- Delegation mount timeout and disposal release the injection fiber, reject late service arrivals, and restore conflicting rows even when disposal overlaps initialization without writing YAML.
- Steer/completion race: lead messages arriving just as a Codex turn completes are no longer marked processed and lost; undelivered messages start a follow-up turn on the same Codex thread.
- Lost `turn/steer` or `turn/start` RPC responses enter reconciliation using `clientUserMessageId` and return `uncertain` until confirmed or ruled out, never blindly resending user instructions.
- Cancellation safety: aborts and `interrupt_agent` / browser Stop apply a per-child generation fence and `turn/interrupt` inside the child lock so late RPC responses cannot overwrite `aborted`, and cancellation between tool calls interrupts an active Codex turn.

- Repository collaboration guide, Node-based forbidden-reference scanner, Git hook installers, and text-encoding checks.

## [0.1.0] - 2027-01-01

### Added

- Initial release: DSH Host plugin providing resumable, interactive native Codex app-server subagents with six tools (`codex_run`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, `codex_status`).
- Deterministic local approval on DSH 0.3 with zero LLM approval calls, and on-request auxiliary-model approval on DSH 0.4.
- Built-in isolated test suite runnable with `node scripts/test.cjs`.
