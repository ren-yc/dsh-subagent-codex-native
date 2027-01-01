'use strict';

const { PRESET_ID } = require('./constants.cjs');

function isDelegatedChildHeader(header, expectedPreset = PRESET_ID) {
  if (!header || typeof header !== 'object') return false;
  if (typeof header.parentSession !== 'string' || header.parentSession.length === 0) return false;
  if (header.origin !== 'subagent') return false;
  if (!Number.isInteger(header.delegationDepth) || header.delegationDepth < 1) return false;
  if (header.agentPreset !== expectedPreset) return false;
  return true;
}

function assertDelegatedChild({ sessionId, header, expectedPreset = PRESET_ID }) {
  if (!header || typeof header !== 'object') {
    throw new Error('codex-native-relay: child session header is unavailable');
  }
  if (header.id !== undefined && String(header.id) !== String(sessionId)) {
    throw new Error('codex-native-relay: session header does not match the requested child session');
  }
  if (typeof header.parentSession !== 'string' || header.parentSession.length === 0) {
    throw new Error('codex-native-relay: relay requires a delegated subagent session with a parent session');
  }
  if (header.origin !== 'subagent') {
    throw new Error(`codex-native-relay: relay requires a delegated subagent session (origin=${String(header.origin)})`);
  }
  if (!Number.isInteger(header.delegationDepth) || header.delegationDepth < 1) {
    throw new Error('codex-native-relay: relay requires a delegated subagent session with delegationDepth >= 1');
  }
  if (header.agentPreset !== expectedPreset) {
    throw new Error(`codex-native-relay: relay requires preset "${expectedPreset}" (got ${String(header.agentPreset)})`);
  }
}

module.exports = { isDelegatedChildHeader, assertDelegatedChild };
