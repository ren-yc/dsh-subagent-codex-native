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

### Fixed

- Stop persists an independent cancellation ledger before the first thread binding or a pending RPC completes; pre-stop queued calls cannot submit after the child lock is released, and distinct stopped DSH turns each retain their cancelled inputs.
- Recovery no longer writes stale snapshot cursors before reading the newer Session state. Durable-record deduplication follows the live Session object, and a successful atomic snapshot does not wait for a blocked Session flush.
- Stop discovers an active server turn even when a lost start response left the local turn id stale; expired stop confirmations cannot interrupt subsequently admitted work.
- Relay child model changes are rejected before another model is called, with the configured route shown for recovery; DSH compaction is also blocked for relay children when a separate summarization model is selected.
- Relay poll arguments now use only DSH-supported JSON Schema keywords, with optional positive safe integers checked at execution.
- Recovery selects a complete versioned input cursor instead of merging withdrawn message ids, persists cancellation markers, and retries failed Session writes without prematurely deduplicating them. New submissions stop if neither durable storage path succeeds.
- Reconciliation requires exact client message identity for delivery confirmation and authoritative complete history for non-delivery evidence; repeated text, failed history queries and partial history cannot trigger a blind resend. Budget expiry retains the unresolved submission.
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
