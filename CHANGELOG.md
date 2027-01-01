# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- Optional experimental local relay (`relay.enabled`): deterministic `codex-native-relay` LLM adapter, `codex-native-relay` agent preset with a single `codex_relay_step` tool, and a host broker that binds delegated child sessions to native Codex app-server threads with bounded polling, same-thread follow-up and permission intersection. Disabled by default; the six `codex_native_*` tools remain unchanged.
- Repository collaboration guide, Node-based forbidden-reference scanner, Git hook installers, and text-encoding checks.

## [0.1.0] - 2027-01-01

### Added

- Initial release: DSH Host plugin providing resumable, interactive native Codex app-server subagents with six tools (`codex_run`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, `codex_status`).
- Deterministic local approval on DSH 0.3 with zero LLM approval calls, and on-request auxiliary-model approval on DSH 0.4.
- Built-in isolated test suite runnable with `node scripts/test.cjs`.
