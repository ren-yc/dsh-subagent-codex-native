'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { assertDelegatedChild } = require('./identity.cjs');

/**
 * Host broker skeleton for the deterministic relay.
 *
 * Per-child state lives here, never in the shared preset plugin instance.
 * This implementation only records the probe handshake and persists a small
 * JSON snapshot when a state directory is configured; later milestones replace
 * the snapshot with the WAL/journal and Codex thread ownership state.
 */
class RelayBroker {
  constructor({ config, logger, ctx }) {
    this.config = config;
    this.logger = logger;
    this.ctx = ctx;
    this.stateDir = config.relay?.stateDir;
    this.sessions = new Map();
    this.preset = { id: config.relay?.preset, registered: false, error: undefined };
    if (this.stateDir) {
      try {
        fs.mkdirSync(this.stateDir, { recursive: true });
      } catch (err) {
        this.logger?.warn?.(`codex-native-relay: cannot create stateDir ${this.stateDir}: ${String(err?.message || err)}`);
      }
    }
  }

  notePreset(result) {
    this.preset = { ...this.preset, ...result };
  }

  sessionHeader(sessionId) {
    try {
      const sessions = this.ctx?.get?.('sessions') ?? this.ctx?.sessions;
      const session = sessions?.get?.(sessionId);
      const header = session?.header;
      if (!header) return undefined;
      return {
        id: String(header.id ?? sessionId),
        cwd: header.cwd,
        parentSession: header.parentSession === undefined ? undefined : String(header.parentSession),
        origin: header.origin,
        delegationDepth: header.delegationDepth,
        agentPreset: header.agentPreset,
        isSeeded: header.isSeeded,
      };
    } catch {
      return undefined;
    }
  }

  ensureSession(sessionId) {
    const key = String(sessionId);
    let state = this.sessions.get(key);
    if (!state) {
      state = {
        schemaVersion: 1,
        relayAbiVersion: 1,
        sessionId: key,
        phase: 'new',
        adapterCalls: 0,
        toolCalls: 0,
        toolNames: [],
        header: this.sessionHeader(key),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.sessions.set(key, state);
    }
    return state;
  }

  getState(sessionId) {
    return this.sessions.get(String(sessionId));
  }

  noteAdapterCall(sessionId, details) {
    const state = this.ensureSession(sessionId);
    state.adapterCalls += 1;
    state.toolNames = Array.isArray(details.toolNames) ? details.toolNames : state.toolNames;
    state.messageCount = details.messageCount;
    state.lastRole = details.lastRole;
    state.updatedAt = new Date().toISOString();
    if (details.header && !state.header) state.header = details.header;
    this.persist(state);
    return state;
  }

  nextToolCall(sessionId) {
    const state = this.ensureSession(sessionId);
    state.callSeq = (state.callSeq ?? 0) + 1;
    return {
      id: `relay-${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}-${state.callSeq}`,
      sequence: state.callSeq,
    };
  }

  probeStep({ agentId, args, exec, visibleTools, hiddenToolsVisible }) {
    const sessionId = String(agentId ?? '');
    if (!sessionId) throw new Error('codex_relay_step requires a child Agent identity');
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`codex_relay_step has no relay state for child session ${sessionId}; the relay adapter must bind the child first`);
    }
    if (exec?.agent && String(exec.agent.id) !== sessionId) {
      throw new Error('codex_relay_step identity mismatch between execution agent and broker session');
    }
    const header = this.sessionHeader(sessionId);
    assertDelegatedChild({
      sessionId,
      header,
      expectedPreset: this.config.relay?.preset,
    });
    state.header = header;
    state.toolCalls += 1;
    state.phase = 'probe-done';
    state.updatedAt = new Date().toISOString();
    state.result = {
      status: 'probe-ok',
      sessionId,
      agentId: sessionId,
      step: state.toolCalls,
      action: args?.action ?? 'advance',
      toolsOffered: state.toolNames,
      visibleTools,
      hiddenToolsVisible,
      messageCount: state.messageCount,
      parentSessionId: state.header.parentSession,
      agentPreset: state.header.agentPreset,
      cwd: state.header.cwd,
    };
    this.persist(state);
    return state.result;
  }

  recordFinal(sessionId, text) {
    const state = this.ensureSession(sessionId);
    state.phase = 'completed';
    state.finalText = text;
    state.updatedAt = new Date().toISOString();
    this.persist(state);
    return state;
  }

  report() {
    return {
      schemaVersion: 1,
      relayAbiVersion: 1,
      preset: this.preset,
      sessions: [...this.sessions.values()],
      updatedAt: new Date().toISOString(),
    };
  }

  persist(state) {
    if (!this.stateDir) return;
    try {
      const safe = String(state.sessionId).replace(/[^A-Za-z0-9._-]/g, '_');
      const file = path.join(this.stateDir, `${safe}.json`);
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
      fs.renameSync(temp, file);
      const reportFile = path.join(this.stateDir, 'relay-report.json');
      const reportTemp = `${reportFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(reportTemp, JSON.stringify(this.report(), null, 2) + '\n', 'utf8');
      fs.renameSync(reportTemp, reportFile);
    } catch (err) {
      this.logger?.warn?.(`codex-native-relay: cannot persist broker state: ${String(err?.message || err)}`);
    }
  }

  dispose() {
    this.sessions.clear();
  }
}

module.exports = { RelayBroker };
