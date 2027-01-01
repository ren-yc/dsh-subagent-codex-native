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

- Steer/completion race: lead messages arriving just as a Codex turn completes are no longer marked processed and lost; undelivered messages start a follow-up turn on the same Codex thread.
- Lost `turn/steer` or `turn/start` RPC responses enter reconciliation using `clientUserMessageId` and return `uncertain` until confirmed or ruled out, never blindly resending user instructions.
- Cancellation safety: aborts and `interrupt_agent` / browser Stop apply a per-child generation fence and `turn/interrupt` inside the child lock so late RPC responses cannot overwrite `aborted`, and cancellation between tool calls interrupts an active Codex turn.

- Repository collaboration guide, Node-based forbidden-reference scanner, Git hook installers, and text-encoding checks.

## [0.1.0] - 2027-01-01

### Added

- Initial release: DSH Host plugin providing resumable, interactive native Codex app-server subagents with six tools (`codex_run`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, `codex_status`).
- Deterministic local approval on DSH 0.3 with zero LLM approval calls, and on-request auxiliary-model approval on DSH 0.4.
- Built-in isolated test suite runnable with `node scripts/test.cjs`.
