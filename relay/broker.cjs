'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PRESET_ID } = require('./constants.cjs');
const { assertDelegatedChild, isDelegatedChildHeader } = require('./identity.cjs');
const { selectAgentInputs } = require('./input.cjs');
const { createWorkerRuntime } = require('./worker-runtime.cjs');
const { RelayStateStore } = require('./store.cjs');
const { RelayPolicy, policyChanged } = require('./policy.cjs');
const defaultProcessIdentity = require('./process-identity.cjs');
const {
  classifyRpcFailure,
  isConflictOrNoActiveError,
  batchIdOf,
  listRecentTurns,
  reconcileInflightOp,
} = require('./reconcile.cjs');

function cleanFinalText(report) {
  if (report && typeof report.latest_message === 'string' && report.latest_message.trim()) {
    return report.latest_message;
  }
  const lines = [];
  if (report?.error) lines.push(`Codex worker error: ${report.error}`);
  if (Array.isArray(report?.command_results) && report.command_results.length) {
    lines.push(`Codex ran ${report.commands_run ?? report.command_results.length} command(s); exit codes: ${report.command_results.map((c) => String(c.exit_code)).join(', ')}`);
  }
  if (Array.isArray(report?.changed_files) && report.changed_files.length) {
    lines.push(`Changed files: ${report.changed_files.join(', ')}`);
  }
  if (!lines.length) lines.push(`Codex turn ended with status ${String(report?.status || 'unknown')} and no closing message.`);
  return lines.join('\n');
}

function transportMayStillReceive(runtime, transport) {
  const client = runtime?.client;
  const proc = transport?.proc || (client === transport?.client && client?.generation === transport?.generation ? client?.proc : null);
  return Boolean(proc && proc.exitCode === null && proc.signalCode == null);
}

function pendingProcessKey(op) {
  if (op?.kind !== 'start' || !defaultProcessIdentity.validIdentity(op.serverProcess)) return undefined;
  const identity = op.serverProcess;
  return JSON.stringify([op.clientId, op.messageIds, op.startedAt,
    identity.pid, identity.platform, identity.startTime, identity.startTimeKind]);
}

class RetirementTracker {
  constructor() {
    this.bySession = new Map();
  }

  add(sessionId, retirement) {
    let entries = this.bySession.get(sessionId);
    if (!entries) this.bySession.set(sessionId, entries = new Set());
    if (entries.has(retirement)) return;
    entries.add(retirement);
    const promise = retirement.promise && typeof retirement.promise.then === 'function'
      ? retirement.promise : new Promise(() => {});
    const remove = () => {
      entries.delete(retirement);
      if (!entries.size && this.bySession.get(sessionId) === entries) this.bySession.delete(sessionId);
    };
    promise.then(remove, remove);
  }

  pending(sessionId) {
    const entries = this.bySession.get(sessionId);
    if (!entries) return false;
    for (const retirement of entries) if (retirement.pending) return true;
    return false;
  }
}

const rootRetirementTrackers = new WeakMap();

function sharedRetirementTracker(ctx) {
  const root = ctx?.[Symbol.for('cordis.root')] || ctx;
  if (!root || (typeof root !== 'object' && typeof root !== 'function')) return new RetirementTracker();
  let tracker = rootRetirementTrackers.get(root);
  if (!tracker) rootRetirementTrackers.set(root, tracker = new RetirementTracker());
  return tracker;
}

/**
 * Host broker owning every relay child's Codex app-server runtime and thread
 * binding. All mutations of a child's logical state (step and abort) run inside
 * the same per-child lock and check a monotonic abort generation before touching
 * the server, so a cancel can never be overwritten by a late RPC response.
 */
class RelayBroker {
  constructor({ config, baseConfig, deps, logger, ctx, shareAux, recordApi }) {
    this.config = config;
    // Merge config and baseConfig so runtime options (codexBin, launcher,
    // fixedVersion, sandbox, workspaceRoots) supplied on either level are honored.
    this.baseConfig = { ...(baseConfig || {}), ...config, relay: { ...(baseConfig?.relay || {}), ...(config.relay || {}) } };
    this.deps = deps;
    this.logger = logger;
    this.ctx = ctx;
    // A scoped Host can unmount and leave a child to an ancestor Host in the
    // same DSH root; retirement evidence must survive that ownership change.
    this.retirementTracker = sharedRetirementTracker(ctx);
    this.processIdentity = deps?.processIdentity || defaultProcessIdentity;
    this.processIdentities = new WeakMap();
    this.shareAux = shareAux;
    this.stateDir = config.relay?.stateDir;
    this.waitSliceMs = config.relay?.waitSliceMs ?? 8000;
    this.rpcTimeoutMs = config.relay?.rpcTimeoutMs ?? 15000;
    this.uncertainBudgetMs = config.relay?.uncertainBudgetMs ?? 90000;
    this.presetId = config.relay?.preset || PRESET_ID;
    this.sessions = new Map();
    this.locks = new Map();
    this.preset = { id: this.presetId, registered: false, error: undefined };
    this.disposed = false;
    this.suspended = false;
    this.lifecycleEpoch = 0;
    this.pendingRetirements = new Set();
    this.offEvents = [];
    this.workerEnv = Object.freeze({ ...(this.baseConfig.workerEnv || process.env) });
    this.policy = new RelayPolicy(this);
    this.storeOptions = { stateDir: this.stateDir, ctx, logger, recordApi,
      workspaceRoots: this.baseConfig.workspaceRoots, workerEnv: this.workerEnv,
      resolveSessionContext: (id) => this.resolveSessionContext(id) };
    this.store = this.createStore();
    // Seed lightweight known bindings synchronously so getState() reflects the
    // persisted thread id immediately after construction. hydrateState() still
    // merges Session plugin records and checks conflicts before the first step.
    for (const [sid, snap] of this.store.snapshots) {
      const s = this.ensureSession(sid);
      s.threadId = snap.threadId || null;
      s.durableBound = Boolean(snap.durableBound || snap.threadId);
      s.turnsOnThread = Number(snap.turnsOnThread) || 0;
      s.turnSeq = Number(snap.turnSeq) || 0;
      s.lastTurnId = snap.lastTurnId || null;
      s.processedIds = new Set(Array.isArray(snap.processedIds) ? snap.processedIds : []);
      s.cancelledInputIds = new Set(Array.isArray(snap.cancelledInputIds) ? snap.cancelledInputIds : []);
      s.interruptPending = Boolean(snap.interruptPending);
      s.policyStopPending = Boolean(snap.policyStopPending);
      s.processedCount = Number(snap.processedCount) || 0;
      s.finalText = snap.finalText || null;
      s.finalTurnId = snap.finalTurnId || null;
      s.lastResult = snap.result || null;
      s.revision = Number(snap.revision) || 0;
      s.phase = ['completed', 'aborted', 'failed'].includes(snap.phase)
        ? snap.phase : (snap.threadId && snap.finalText ? 'completed' : 'idle');
    }

    this.attachSessionListeners();
  }

  attachSessionListeners() {
    if (typeof this.ctx?.on !== 'function') return;
    const onEvent = (session, event) => {
      if (this.disposed || this.suspended) return;
      const id = session?.id === undefined ? undefined : String(session.id);
      if (!id) return;
      if (this.ownsSession && !this.ownsSession(id)) return;
      if (event?.type === 'turn/end' && event?.data?.reason?.kind === 'aborted') {
        const header = session.header;
        if (!isDelegatedChildHeader(header, this.presetId) || String(header.id) !== id) return;
        const state = this.ensureSession(id);
        state.header = this.sessionHeader(id) || header;
        const turn = event.data.turn;
        if (Number.isSafeInteger(turn) && state.cancelledDshTurns.has(turn)) return;
        void this.abortChild(id, 'DSH turn aborted', {
          turn, messages: session.deriveMessages?.() || this.lastMessagesFor(state),
        }).catch((error) => {
          if ((this.disposed && error?.name === 'RelayDisposedError') || error?.name === 'RelaySuspendedError') return;
          const message = `codex-native-relay: Session abort failed for ${id}: ${String(error?.message || error)}`;
          if (this.logger?.warn) this.logger.warn(message);
          else process.stderr.write(`${message}\n`);
        });
      }
      if (!this.sessions.has(id)) return;
      if (event?.type === 'workspace-root/change' || event?.type === 'sandbox/mode') {
        const state = this.sessions.get(id);
        try { this.policy.read(state); } catch {}
      }
      if (event?.type === 'turn/end') {
        const state = this.sessions.get(id);
        if (state?.wakeWaiters.size) this.wakeAll(state);
      }
    };
    const offSessionEvent = this.ctx.on('session/event', onEvent);
    const offDisposed = this.ctx.on('session/disposed', (session) => {
      const id = session?.id === undefined ? undefined : String(session.id);
      if (!id || !this.sessions.has(id)) return;
      // Release app-server runtime resources, but never interrupt a turn on a
      // thread when the session is merely being unloaded from memory (e.g.
      // subagent activation idle release after settlement). Interrupt only when
      // a turn is actively running AND DSH aborted the turn.
      this.releaseRuntimeOnly(id);
    });
    this.offEvents.push(offSessionEvent, offDisposed);
  }

  releaseRuntimeOnly(sessionId) {
    const id = String(sessionId);
    const state = this.sessions.get(id);
    if (!state || !state.runtime) return;
    // Never tear down an app-server that still has an active turn unless the turn
    // is already settled or uncertain and we have explicitly abandoned control.
    if (state.phase === 'running' || state.inflightOp) return;
    this.retireRuntime(state);
    // If app-server was disposed after settle, the next turn will start a fresh
    // client and thread/resume from durable bindings.
  }

  notePreset(result) {
    if (this.disposed) return;
    this.preset = { ...this.preset, ...result };
  }

  noteSubagentTool(info) {
    if (this.disposed) return;
    this.subagentTool = {
      mounted: Boolean(info?.mounted),
      reused: Boolean(info?.reused),
      disabledRows: Array.isArray(info?.disabledRows) ? info.disabledRows : [],
      error: info?.error,
    };
  }

  sessionOf(sessionId) {
    const sessions = this.ctx?.get?.('sessions');
    return sessions?.get?.(sessionId) || undefined;
  }

  resolveSessionContext(sessionId, preferred) {
    const id = String(sessionId);
    const state = this.sessions.get(id);
    const agent = preferred || this.ctx?.get?.('agents')?.get?.(id) || state?.agent;
    if (!agent?.ctx || !agent.session || String(agent.id) !== id
      || String(agent.session.id ?? agent.session.header?.id) !== id
      || String(agent.session.header?.id) !== id) return undefined;
    const resident = this.sessionOf(id);
    if (resident && resident !== agent.session) return undefined;
    return { agent, ctx: agent.ctx, session: agent.session };
  }

  sessionHeader(sessionId) {
    try {
      const session = this.sessionOf(sessionId);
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

  newSessionState(sessionId) {
    return {
      schemaVersion: 2,
      relayAbiVersion: 1,
      sessionId: String(sessionId),
      phase: 'idle',
      adapterCalls: 0,
      toolCalls: 0,
      callSeq: 0,
      toolNames: [],
      header: this.sessionHeader(sessionId),
      threadId: null,
      durableBound: false,
      activeTurnId: null,
      lastTurnId: null,
      turnSeq: 0,
      turnsOnThread: 0,
      processedIds: new Set(),
      cancelledInputIds: new Set(),
      interruptPending: false,
      processedCount: 0,
      inflightOp: undefined,
      inflightTransport: undefined, // Live process evidence; never persisted.
      inflightProcessExit: undefined, // Exact persisted receiver's exit proof; never persisted.
      abortRequested: false,
      generation: 0,
      loadedFromStore: false,
      finalText: null,
      finalTurnId: null,
      policyEpoch: 0,
      lastResult: null,
      turnAbortCtrl: null,
      runtime: null,
      wakeWaiters: new Set(),
      pendingStepInputs: new Set(),
      cancelledDshTurns: new Set(),
      revision: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  ensureSession(sessionId) {
    const key = String(sessionId);
    let state = this.sessions.get(key);
    if (!state) {
      state = this.newSessionState(key);
      this.sessions.set(key, state);
    }
    return state;
  }

  /** Hydrate state from durable session record + stateDir snapshot once per process. */
  async hydrateState(state) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    if (state.loadedFromStore) return state;
    const loaded = await this.store.loadForSession(state.sessionId);
    this.assertLifecycle(epoch);
    if (state.threadId && loaded.threadId && state.threadId !== loaded.threadId) {
      throw new Error('codex-native-relay: persisted threadId conflicts with the previous Host binding');
    }
    if (state.reloadAfterHandoff) {
      this.setInflightOp(state, loaded.inflightOp);
      state.lastTurnId = loaded.lastTurnId || null;
      state.activeTurnId = null;
      state.turnsOnThread = loaded.turnsOnThread || 0;
      state.reloadAfterHandoff = false;
    }
    // Merge any in-memory state created by noteAdapterCall before first step.
    if (!state.threadId && loaded.threadId) state.threadId = loaded.threadId;
    state.durableBound = Boolean(state.durableBound || loaded.durableBound);
    state.turnsOnThread = Math.max(state.turnsOnThread || 0, loaded.turnsOnThread || 0);
    if (!state.lastTurnId) state.lastTurnId = loaded.lastTurnId;
    state.processedIds = new Set(loaded.processedIds || []);
    for (const pid of loaded.cancelledInputIds || []) state.cancelledInputIds.add(pid);
    state.interruptPending = Boolean(loaded.interruptPending || state.abortRequested);
    state.policyStopPending = Boolean(loaded.policyStopPending);
    state.processedCount = loaded.processedCount || 0;
    if (!state.inflightOp && loaded.inflightOp) {
      this.setInflightOp(state, loaded.inflightOp);
    }
    state.finalText = loaded.finalText ?? null;
    state.finalTurnId = loaded.finalTurnId ?? null;
    state.lastResult = loaded.lastResult ?? null;
    // Preserve durable terminal status; active server state is rechecked by step.
    if (loaded.restored && !state.abortRequested) state.phase = loaded.phase;
    state.loadedFromStore = true;
    // Advance revision past the highest durable revision seen so subsequent
    // appends never regress in revision ordering.
    state.revision = Math.max(state.revision || 0, loaded.revision || 0);
    return state;
  }

  getState(sessionId) {
    return this.sessions.get(String(sessionId));
  }

  noteAdapterCall(sessionId, details) {
    this.assertLive();
    const state = this.ensureSession(sessionId);
    state.adapterCalls += 1;
    state.toolNames = Array.isArray(details.toolNames) ? details.toolNames : state.toolNames;
    state.messageCount = details.messageCount;
    state.lastRole = details.lastRole;
    state.updatedAt = new Date().toISOString();
    if (details.header) state.header = details.header;
    this.persistLight(state);
    return state;
  }

  nextToolCall(sessionId) {
    this.assertLive();
    const state = this.ensureSession(sessionId);
    state.callSeq += 1;
    const call = {
      id: `relay-${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}-${state.callSeq}`,
      sequence: state.callSeq,
    };
    state.adapterCallReceipt = { id: call.id, session: this.sessionOf(sessionId) };
    return call;
  }

  /** Serialize relay steps and state-mutating aborts for one child. */
  withChildLock(sessionId, fn) {
    const key = String(sessionId);
    const prev = this.locks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this.locks.set(key, run.catch(() => {}));
    return run;
  }

  confineCwd(cwd) {
    const roots = this.baseConfig.workspaceRoots;
    const fallback = roots[0];
    const target = cwd || fallback;
    if (typeof target !== 'string' || !path.isAbsolute(target)) {
      throw new Error(`codex-native-relay: child cwd must be an absolute path (got ${String(target)})`);
    }
    const real = fs.realpathSync.native(target);
    if (!fs.statSync(real).isDirectory()) throw new Error(`codex-native-relay: cwd is not a directory: ${target}`);
    const inside = roots.some((root) => {
      const rel = path.relative(root, real);
      const cmp = process.platform === 'win32' ? rel.toLowerCase() : rel;
      return cmp === '' || (!cmp.startsWith('..') && !path.isAbsolute(cmp));
    });
    if (!inside) throw new Error(`codex-native-relay: child cwd ${real} is outside configured workspaceRoots`);
    return real;
  }

  effectiveSandbox(sessionId) {
    return this.policy.read(this.ensureSession(sessionId)).mode;
  }

  ensureRuntime(sessionId) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    const state = this.ensureSession(sessionId);
    if (state.runtime) return state.runtime;
    if (!this.deps || typeof this.deps.AppServerClient !== 'function' || typeof this.deps.Controller !== 'function') {
      throw new Error('codex-native-relay: Codex app-server runtime is not available in this host');
    }
    const runtime = createWorkerRuntime({
      deps: this.deps,
      config: {
        ...this.baseConfig,
        sandbox: this.effectiveSandbox(sessionId),
        workerEnv: this.workerEnv,
      },
      logger: this.logger,
      onEvent: (ev) => {
        if (this.disposed || this.suspended || epoch !== this.lifecycleEpoch) return;
        if (ev?.type === '_exit') {
          // Mark local in-memory progress stale so next step resumes thread on a new process.
          if (state.phase === 'running') state.phase = 'uncertain';
        }
        for (const waiter of [...state.wakeWaiters]) {
          try { waiter(); } catch {}
        }
      },
    });
    if (typeof this.shareAux === 'function') this.shareAux(runtime.controller);
    state.runtime = runtime;
    state.authority = undefined;
    runtime.controller.relayApprovalGuard = (tid, turnId) => this.policy.approval(state, tid, turnId);
    runtime.relayResumeOptions = (signal) => {
      const snapshot = this.policy.read(state);
      const generation = state.generation;
      runtime.controller.config.sandbox = snapshot.mode;
      runtime.controller.config.workspaceRoots = [snapshot.cwd];
      return { cwd: snapshot.cwd, sendGuard: this.policy.threadSendGuard(state, snapshot, generation, signal, true) };
    };
    return runtime;
  }

  verifyChild(sessionId, exec) {
    if (exec?.agent && String(exec.agent.id) !== String(sessionId)) {
      throw new Error('codex_relay_step identity mismatch between execution agent and broker session');
    }
    const header = this.sessionHeader(sessionId);
    assertDelegatedChild({ sessionId, header, expectedPreset: this.presetId });
    if (exec?.agent?.ctx) {
      const live = this.resolveSessionContext(sessionId, exec.agent);
      if (!live) throw new Error('codex_relay_step requires the live child Agent and Session service domain');
      this.ensureSession(sessionId).agent = exec.agent;
    }
    return header;
  }

  pendingInputs(state, messages) {
    const inputs = selectAgentInputs(messages);
    const cancelled = state.cancelledInputIds;
    const pending = [];
    for (let i = 0; i < inputs.length; i += 1) {
      const item = inputs[i];
      if (item.id) {
        if (state.processedIds.has(item.id)) continue;
        // Skip instructions that the user explicitly cancelled (pre-stop) so
        // an unconfirmed pre-stop submission never re-ignites after Stop.
        if (cancelled && cancelled.has(item.id)) continue;
        pending.push(item);
      } else if (i >= state.processedCount) {
        pending.push(item);
      }
    }
    return { all: inputs, pending };
  }

  markIdsProcessed(state, ids) {
    for (const id of ids) if (id) state.processedIds.add(id);
  }

  unmarkIds(state, ids) {
    for (const id of ids) if (id) state.processedIds.delete(id);
  }

  setInflightOp(state, op) {
    state.inflightOp = op;
    state.inflightTransport = undefined;
    state.inflightProcessExit = undefined;
  }

  clearInflightOp(state) {
    this.setInflightOp(state, undefined);
  }

  trackRetirement(retirement) {
    if (!retirement.pending) return;
    this.retirementTracker.add(retirement.sessionId, retirement);
    if (this.pendingRetirements.has(retirement)) return;
    this.pendingRetirements.add(retirement);
    retirement.promise.then(() => this.pendingRetirements.delete(retirement));
  }

  get retirement() {
    return Promise.all([...this.pendingRetirements].map((retirement) => retirement.promise));
  }

  retiredTransportPending(sessionId) {
    return this.retirementTracker.pending(sessionId)
      || [...this.pendingRetirements].some((retirement) => retirement.pending && retirement.sessionId === sessionId);
  }

  async captureServerProcess(runtime) {
    const client = runtime?.client;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const proc = client?.proc;
      if (!proc || !Number.isSafeInteger(proc.pid) || proc.pid <= 0 || proc.exitCode != null
        || proc.signalCode != null || proc.killed) {
        throw new Error('codex-native-relay: app-server process is not available to record submission identity');
      }
      let identity = this.processIdentities.get(proc);
      if (!identity) {
        identity = await this.processIdentity.captureProcessIdentity(proc.pid);
        if (!defaultProcessIdentity.validIdentity(identity) || identity.pid !== proc.pid) {
          throw new Error('codex-native-relay: cannot record app-server process identity before turn/start');
        }
        this.processIdentities.set(proc, identity);
      }
      if (client.proc === proc && proc.exitCode == null && proc.signalCode == null && !proc.killed) {
        return { proc, identity };
      }
    }
    throw new Error('codex-native-relay: app-server process changed while recording submission identity');
  }

  async serverProcessMayStillReceive(state) {
    const op = state.inflightOp;
    const key = pendingProcessKey(op);
    if (state.inflightProcessExit !== key) state.inflightProcessExit = undefined;
    if (op?.kind !== 'start') return false;
    // Legacy intents may omit identity. Positive history can still confirm
    // them, but absence of identity is never proof that their receiver exited.
    if (!key) return true;
    const epoch = this.lifecycleEpoch;
    let status;
    try {
      status = await this.processIdentity.inspectProcessIdentity(op.serverProcess);
    } catch {}
    if (state.inflightOp !== op || pendingProcessKey(op) !== key
      || this.disposed || this.suspended || this.lifecycleEpoch !== epoch) return true;
    // A later inconclusive probe cannot revoke positive exit evidence for the
    // same intent. A positive live result still blocks negative history proof.
    if (status === 'gone') state.inflightProcessExit = key;
    return status === 'alive' || state.inflightProcessExit !== key;
  }

  retireRuntime(state) {
    const runtime = state.runtime;
    if (!runtime) return;
    const client = runtime.client;
    const proc = client?.proc;
    try { runtime.dispose(); } catch {}
    const retired = client?.retired;
    if (retired?.then || (proc && proc.exitCode === null && proc.signalCode == null)) {
      const retirement = { sessionId: state.sessionId, pending: true };
      retirement.promise = new Promise((resolve) => {
        // Missing or rejected confirmation must never authorize a resend.
        if (retired?.then) Promise.resolve(retired).then(() => {
          retirement.pending = false;
          resolve();
        }, () => {});
      });
      this.trackRetirement(retirement);
    }
    state.runtime = null;
    state.inflightTransport = undefined;
  }

  assertGeneration(state, generation, signal) {
    this.assertLive();
    if (generation < state.handoffGeneration) throw this.suspensionError();
    if (!this.disposed && !signal?.aborted && !state.abortRequested && state.generation === generation) return;
    const err = new Error('Codex relay operation was cancelled before completion.');
    err.name = 'AbortError';
    throw err;
  }

  assertLive() {
    if (this.suspended && !this.disposed) throw this.suspensionError();
    if (!this.disposed) return;
    const err = new Error('codex-native-relay: broker is disposed');
    err.name = 'RelayDisposedError';
    throw err;
  }

  suspensionError() {
    const err = new Error('codex-native-relay: Host registration was suspended');
    err.name = 'RelaySuspendedError';
    return err;
  }

  assertLifecycle(epoch) {
    this.assertLive();
    if (epoch !== this.lifecycleEpoch) throw this.suspensionError();
  }

  createStore(previousDirectory) {
    const epoch = this.lifecycleEpoch;
    return new RelayStateStore({ ...this.storeOptions, previousDirectory, lifecycleGuard: () => this.assertLifecycle(epoch) });
  }

  suspend() {
    if (this.disposed || this.suspended) return;
    this.suspended = true;
    this.lifecycleEpoch += 1;
    for (const state of this.sessions.values()) {
      state.handoffGeneration = ++state.generation;
      state.authority = undefined;
      state.adapterCallReceipt = undefined;
      state.loadedFromStore = false;
      state.reloadAfterHandoff = true;
      state.startAdmission = undefined;
      state.inflightTransport = undefined;
      state.inflightProcessExit = undefined;
      try { state.turnAbortCtrl?.abort(this.suspensionError()); } catch {}
      // Stop admission belongs to the retiring lifecycle. Keep historical
      // cancellation ids; hydration reloads the latest durable stop intent.
      state.abortRequested = false;
      state.cancellationGeneration = undefined;
      state.cancellationPersistenceError = undefined;
      state.cancellationWrite = undefined;
      state.pendingInterruptPromise = undefined;
      state.turnAbortCtrl = null;
      this.retireRuntime(state);
      this.wakeAll(state);
    }
  }

  activate(previous) {
    for (const retirement of previous?.pendingRetirements || []) this.trackRetirement(retirement);
    this.suspended = false;
    this.assertLive();
    try {
      const prior = previous?.store.trustedDirectory;
      const directory = prior?.root === this.store.trustedDirectory?.root ? prior : this.store.trustedDirectory;
      this.store = this.createStore(directory);
    } catch (error) {
      this.suspended = true;
      throw error;
    }
  }

  rememberCancelledInputs(state, messages = this.lastMessagesFor(state)) {
    if (!state.cancelledInputIds) state.cancelledInputIds = new Set();
    for (const id of state.processedIds) state.cancelledInputIds.add(id);
    for (const item of selectAgentInputs(messages)) {
      if (item.id) state.cancelledInputIds.add(item.id);
    }
    for (const id of state.inflightOp?.messageIds || []) state.cancelledInputIds.add(id);
    for (const inputs of state.pendingStepInputs) {
      for (const item of inputs) if (item.id) state.cancelledInputIds.add(item.id);
    }
  }

  saveCancellation(state) {
    const epoch = this.lifecycleEpoch;
    // Capture ids now; later input may arrive while the RPC or child lock waits.
    const captured = { sessionId: state.sessionId, cancelledInputIds: new Set(state.cancelledInputIds) };
    let write;
    try { write = this.store.persistCancelledInputs(captured); }
    catch (err) { write = Promise.reject(err); }
    state.cancellationWrite = Promise.resolve(write).catch((err) => {
      if (this.disposed || epoch !== this.lifecycleEpoch) return false;
      state.cancellationPersistenceError = String(err?.message || err);
      this.logger?.warn?.(`codex-native-relay: cancellation state could not be persisted: ${state.cancellationPersistenceError}`);
      return false;
    });
    return state.cancellationWrite;
  }

  dshTurnOf(session) {
    const events = session?.ownEvents?.();
    return Array.isArray(events) ? events.findLast((event) => event?.type === 'turn/start')?.data?.turn : undefined;
  }

  observeCancellation(state, reason, { messages, turn } = {}) {
    if (this.disposed) return;
    const epoch = this.lifecycleEpoch;
    state.abortRequested = true;
    state.policyStopPending = false;
    const session = this.sessionOf(state.sessionId);
    const observedTurn = turn ?? this.dshTurnOf(session);
    if (Number.isSafeInteger(observedTurn)) state.cancelledDshTurns.add(observedTurn);
    this.rememberCancelledInputs(state, messages || session?.deriveMessages?.() || this.lastMessagesFor(state));
    state.generation += 1;
    state.cancellationGeneration = state.generation;
    state.cancellationPersistenceError = undefined;
    state.interruptPending = true;
    state.phase = 'uncertain';
    this.saveCancellation(state);
    if (state.loadedFromStore && state.threadId) {
      this.persistDurable(state, { flush: true }).catch((err) => {
        if (this.disposed || epoch !== this.lifecycleEpoch) return;
        state.cancellationPersistenceError = String(err?.message || err);
      });
    }
    try { state.turnAbortCtrl?.abort(new Error(reason || 'relay aborted')); } catch {}
    this.wakeAll(state);
    if (state.runtime && state.threadId) {
      try { state.runtime.controller.fireInterruptImmediate(state.threadId, state.activeTurnId || state.inflightOp?.turnId || state.lastTurnId); } catch {}
    }
  }

  /** processedCount is only an ordering watermark; never advance past gaps. */
  advanceProcessedCount(state, allInputs) {
    let n = 0;
    while (n < allInputs.length) {
      const id = allInputs[n].id;
      if (id) {
        if (!state.processedIds.has(id)) break;
      } else if (n >= state.processedCount) {
        break;
      }
      n += 1;
    }
    state.processedCount = n;
  }

  batchIds(pending) {
    return pending.map((p, i) => p.id || `idx:${stateIndexToken(p, i)}`);
  }

  wakeAll(state) {
    const waiters = [...state.wakeWaiters];
    state.wakeWaiters.clear();
    for (const w of waiters) {
      try { w(); } catch {}
    }
  }

  /** Bounded wait for the active turn, returning early on new lead input or cancel. */
  waitSlice(state, turnId, signal) {
    const { controller } = state.runtime;
    const sliceSeconds = this.waitSliceMs / 1000;
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      let loopTimer;
      let wakeTimer;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(wakeTimer);
        clearInterval(loopTimer);
        state.wakeWaiters.delete(onWake);
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      };
      const onWake = () => {
        if (settled || wakeTimer !== undefined) return;
        wakeTimer = setTimeout(finish, 50);
        wakeTimer.unref?.();
      };
      const onAbort = () => {
        // Signal path: fire-and-forget interrupt, state update happens in locked step.
        try { controller.fireInterruptImmediate(state.threadId, turnId); } catch {}
        finish();
      };
      // Session.seq and the watermark are exclusive ends: new events start here.
      let baselineSeq = state.inboxWatermarkSeq || 0;
      try {
        const session = this.sessionOf(state.sessionId);
        if (session) baselineSeq = Math.max(baselineSeq, Number(session.seq) || 0);
      } catch {}
      loopTimer = setInterval(() => {
        try {
          const session = this.sessionOf(state.sessionId);
          if (!session || typeof session.ownEvents !== 'function') return;
          const events = session.ownEvents();
          let found = false;
          for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (!ev || (Number(ev.seq) || 0) < baselineSeq) break;
            if (ev.type === 'agent/inbox/spliced'
              && (ev.data?.target === 'next-step' || ev.data?.target === 'next-turn')
              && Array.isArray(ev.data.inserted) && ev.data.inserted.length > 0) {
              const kind = ev.data.inserted[0]?.source?.kind;
              if (kind === undefined || kind === 'user' || kind === 'agent-message') found = true;
            }
          }
          if (found) {
            baselineSeq = Number(session.seq) || baselineSeq;
            state.inboxWatermarkSeq = baselineSeq;
            onWake();
          }
        } catch {}
      }, 100);
      loopTimer.unref?.();
      timer = setTimeout(finish, Math.max(1, this.waitSliceMs));
      timer.unref?.();
      state.wakeWaiters.add(onWake);
      if (signal?.aborted || state.abortRequested) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        controller.waitForTurn(state.threadId, turnId, sliceSeconds, signal).then(finish, finish);
      } catch {
        finish();
      }
    });
  }

  /**
   * Abort a child's active Codex turn. Mutates logical state inside withChildLock
   * (except the network interrupt itself, which is issued immediately so it is
   * never queued behind a hanging start/steer RPC).
   */
  async abortChild(sessionId, reason, observed) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    const id = String(sessionId);
    const state = this.sessions.get(id);
    if (!state) return { interrupted: false, status: 'unknown' };

    // Synchronously raise generation fence and abort signal before any await.
    // Also remember which message ids were already being processed at the
    // moment the user asked to stop: if an unconfirmed steer is later found to
    // be undelivered, those pre-stop messages must NOT re-ignite a new turn on
    // their own (only messages arriving AFTER the stop should start work).
    this.observeCancellation(state, reason, observed);
    const generation = state.generation;

    const turnId = state.activeTurnId || state.inflightOp?.turnId || state.lastTurnId;

    // Finalize state inside the child lock so a concurrent step cannot
    // overwrite 'aborted' back to 'completed' or start a new turn afterwards.
    await this.withChildLock(id, async () => {
      this.assertLifecycle(epoch);
      await this.hydrateState(state);
      await this.finishAbortedStep(state, turnId);
    }).catch((err) => {
      this.assertLifecycle(epoch);
      state.phase = 'uncertain';
      state.cancellationPersistenceError = String(err?.message || err);
    });

    // The immediate interrupt has been issued and cancelledInputIds records the
    // pre-stop instructions to suppress. Always clear abortRequested here so a
    // child stopped while uncertain (inflightOp) is NOT permanently stuck in
    // aborted state; subsequent step() checks signal.aborted for its own call
    // lifetime and consults cancelledInputIds to avoid re-igniting pre-stop work.
    this.assertLifecycle(epoch);
    if (state.generation === generation) state.abortRequested = false;
    return {
      interrupted: state.phase === 'aborted' && !state.interruptPending,
      status: state.phase,
      ...(state.cancellationPersistenceError ? { persistenceError: state.cancellationPersistenceError } : {}),
    };
  }

  async drainBlockingQuestions(sessionId, turnId, signal) {
    const state = this.sessions.get(String(sessionId));
    if (!state?.runtime || !state.threadId) return 0;
    const generation = state.generation;
    const controller = state.runtime.controller;
    const signals = [signal, state.turnAbortCtrl?.signal].filter(Boolean);
    const questionSignal = signals.length ? AbortSignal.any(signals) : undefined;
    const pending = controller.pendingFor(state.threadId);
    let count = 0;
    for (const item of pending) {
      this.assertGeneration(state, generation, signal);
      try {
        await controller.respondEmpty(item.request_id, state.threadId, turnId, questionSignal);
      } catch (err) {
        throw new Error(`codex-native-relay: automatic empty answer failed: ${String(err?.message || err)}`, { cause: err });
      }
      this.assertGeneration(state, generation, signal);
      count += 1;
      state.autoAnsweredQuestions = (state.autoAnsweredQuestions || 0) + 1;
    }
    return count;
  }

  persistLight(state) {
    // Best-effort lightweight persistence (signature deduped, never blocks caller).
    if (!state.loadedFromStore) return;
    this.store.persist(state, { lightweight: true }).catch(() => {});
  }

  async persistDurable(state, opts = {}) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    await this.store.persist(state, { required: true, ...opts });
    this.assertLifecycle(epoch);
  }

  ensureDurableBound(state) {
    if (!state.threadId || state.durableBound) return;
    state.durableBound = true;
    this.persistDurable(state, { flush: true, forceSession: true }).catch((err) => {
      if (this.disposed) return;
      // Session record failed; stateDir snapshot already written synchronously.
      this.logger?.warn?.(`codex-native-relay: could not flush session record for ${state.sessionId}: ${String(err?.message || err)}`);
    });
  }

  /** Resume a persisted Codex thread and surface a hard error if rollout is missing. */
  async resumeBoundThread(state, runtime, cwd, signal) {
    if (!state.threadId) return;
    const snapshot = this.policy.read(state);
    const generation = state.generation;
    const sendGuard = this.policy.threadSendGuard(state, snapshot, generation, signal, true);
    runtime.controller.config.sandbox = snapshot.mode;
    runtime.controller.config.workspaceRoots = [snapshot.cwd];
    if (runtime.controller.isThreadLoaded?.(runtime.controller.threads.get(state.threadId))) return;
    await runtime.controller.ensureLoaded(state.threadId, { cwd: snapshot.cwd, sendGuard }, signal);
    sendGuard();
  }

  adapterSnapshot(sessionId) {
    if (this.disposed || this.suspended) return undefined;
    const state = this.getState(sessionId);
    const authority = state?.authority;
    if (!authority || authority.session !== this.sessionOf(sessionId) || authority.runtime !== state.runtime
      || authority.controller !== state.runtime?.controller || authority.clientGeneration !== state.runtime?.client?.generation
      || authority.generation !== state.generation || authority.policyEpoch !== state.policyEpoch
      || state.phase === 'uncertain' || state.inflightOp || state.interruptPending) return undefined;
    return state.lastResult;
  }

  markAuthority(state) {
    state.authority = { session: this.sessionOf(state.sessionId), runtime: state.runtime,
      controller: state.runtime?.controller, clientGeneration: state.runtime?.client?.generation,
      generation: state.generation, policyEpoch: state.policyEpoch };
  }

  async recoverAuthority(state, runtime, signal) {
    if (!state.threadId) return true;
    if (this.adapterSnapshot(state.sessionId)) return true;
    const generation = state.generation;
    let response;
    try { response = await runtime.client.call('thread/turns/list', {
      threadId: state.threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
    }, this.rpcTimeoutMs, signal); } catch {}
    this.assertGeneration(state, generation, signal);
    const latest = Array.isArray(response?.data) ? response.data[0] : undefined;
    if (Array.isArray(response?.data) && response.data.length === 0 && !state.lastTurnId
      && !state.turnsOnThread && !state.inflightOp) return true;
    if (!latest || typeof latest.id !== 'string' || !latest.id || !Array.isArray(latest.items)
      || (latest.itemsView !== undefined && latest.itemsView !== 'full')
      || (response?.itemsView !== undefined && response.itemsView !== 'full')
      || !['inProgress', 'completed', 'interrupted', 'aborted', 'failed', 'error'].includes(latest.status)
      || latest.items.some((item) => !item || typeof item.type !== 'string')) {
      state.phase = 'uncertain';
      return false;
    }
    const local = runtime.controller.threads.get(state.threadId);
    if (!local) { state.phase = 'uncertain'; return false; }
    const crashInterrupted = latest.status === 'inProgress' && local.status === 'interrupted'
      && local.lastTurnStatuses?.[latest.id] === 'interrupted';
    const status = crashInterrupted ? 'interrupted' : latest.status;
    const stoppedByUser = state.phase === 'aborted' && state.cancelledInputIds.size && !state.interruptPending && !state.inflightOp;
    local.items = [];
    local.itemsBytes = 0;
    local.fileChangesById = {};
    local.error = latest.error?.message || (crashInterrupted ? 'Previous Codex process ended during this turn.' : null);
    local.turnId = latest.id;
    local.status = status;
    local.activeTurnId = status === 'inProgress' ? latest.id : null;
    local.lastTurnStatuses[latest.id] = status;
    runtime.controller.recordItems(state.threadId, latest.id, latest.items, 'completed');
    state.lastTurnId = latest.id;
    state.activeTurnId = local.activeTurnId;
    if (stoppedByUser && status !== 'inProgress') {
      state.phase = 'aborted';
      state.finalText = 'Codex turn was interrupted.';
      state.finalTurnId = latest.id;
      return true;
    }
    state.phase = status === 'inProgress' ? 'running' : 'idle';
    state.finalText = null;
    state.finalTurnId = null;
    if (status !== 'inProgress') await this.finishStepSnapshot(state, runtime.controller.report(state.threadId, latest.id), signal);
    return true;
  }

  async stopForPolicyChange(state, runtime, cwd, signal) {
    if (!state.policyStopPending) return true;
    const generation = state.generation;
    if (state.inflightOp) await this.reconcilePendingState(state, runtime, cwd, signal);
    this.assertGeneration(state, generation, signal);
    const stopped = await this.confirmInterruption(state, state.activeTurnId || state.lastTurnId);
    this.assertGeneration(state, generation, signal);
    if (!stopped.stopped) { state.phase = 'uncertain'; return false; }
    state.policyStopPending = false;
    state.interruptPending = false;
    state.activeTurnId = null;
    state.turnPolicy = undefined;
    state.phase = 'aborted';
    state.finalText = 'Codex turn was interrupted because the child workspace or sandbox policy changed. Previous work was not replayed.';
    state.finalTurnId = stopped.latest?.id || state.lastTurnId;
    state.lastTurnId = state.finalTurnId;
    state.lastResult = { status: 'aborted', text: state.finalText, threadId: state.threadId || undefined, turnId: state.lastTurnId || undefined };
    await this.persistDurable(state);
    this.assertGeneration(state, generation, signal);
    this.markAuthority(state);
    return true;
  }

  /**
   * Reconcile any in-flight or uncertain turn. Returns when state.inflightOp is
   * cleared (either confirmed and adopted, or proven not delivered). Leaves
   * state.phase === 'uncertain' when still undecidable, without resending.
   */
  async reconcilePendingState(state, runtime, cwd, signal) {
    const generation = state.generation;
    state.authority = undefined;
    if (!state.threadId) {
      // A brand-new thread creation or first turn failed before a threadId was
      // persisted; if an op was recorded with threadId=null, re-check stateDir.
      this.clearInflightOp(state);
      return;
    }
    await this.resumeBoundThread(state, runtime, cwd, signal).catch(() => {});
    this.assertGeneration(state, generation, signal);

    if (state.inflightOp) {
      const op = state.inflightOp;
      const liveTransport = transportMayStillReceive(runtime, state.inflightTransport);
      const retiredPending = this.retiredTransportPending(state.sessionId);
      const proc = state.inflightTransport?.proc;
      const observedExit = proc && (proc.exitCode != null || proc.signalCode != null);
      const persistedPending = op.kind === 'start' && !liveTransport && !retiredPending && !observedExit
        ? await this.serverProcessMayStillReceive(state) : false;
      const mayStillReceive = op.kind === 'start' && (liveTransport || retiredPending || persistedPending);
      // Keep exact exit evidence while incomplete history still leaves the op
      // unresolved, especially for legacy intents with no persisted identity.
      if (!liveTransport && !observedExit) state.inflightTransport = undefined;
      const res = await reconcileInflightOp(runtime, state.threadId, op, { cwd, signal, mayStillReceive });
      this.assertGeneration(state, generation, signal);
      if (res.outcome === 'confirmed') {
        // Adopt confirmed operation.
        this.markIdsProcessed(state, op.messageIds || []);
        this.advanceProcessedCount(state, selectAgentInputs(this.lastMessagesFor(state)));
        this.clearInflightOp(state);
        state.lastTurnId = res.turnId;
        state.turnSeq = (state.turnSeq || 0) + (op.kind === 'start' ? 1 : 0);
        if (op.kind === 'start') state.turnsOnThread = (state.turnsOnThread || 0) + 1;
        const report = runtime.controller.report(state.threadId, res.turnId);
        if (report.status === 'inProgress') {
          state.phase = 'running';
          state.activeTurnId = res.turnId;
        } else {
          state.activeTurnId = null;
          state.phase = report.status === 'completed' ? 'completed' : (report.status === 'interrupted' ? 'aborted' : 'failed');
          state.finalText = cleanFinalText(report);
        }
        this.store.persist(state, { lightweight: false }).catch(() => {});
        return;
      }
      if (res.outcome === 'not_submitted') {
        // Proven not delivered: unmark so normal submission path sends them fresh,
        // EXCEPT messages that were already in flight when the user stopped the child.
        // Pre-stop undelivered work stays consumed and is never re-ignited by Stop.
        const cancelledIds = state.cancelledInputIds;
        const toUnmark = (op.messageIds || []).filter((mid) => !(cancelledIds && cancelledIds.has(mid)));
        this.unmarkIds(state, toUnmark);
        this.clearInflightOp(state);
        if (op.kind === 'start') state.phase = 'idle';
        this.store.persist(state, { lightweight: false }).catch(() => {});
        return;
      }
      state.phase = 'uncertain';
      this.persistLight(state);
      return;
    }

    // No explicit inflightOp, but phase was uncertain (e.g. lost steer or app-server crash).
    try {
      const latest = await runtime.controller.getServerLatestTurn(state.threadId, 5000)
        || (await listRecentTurns(runtime, state.threadId, 1))[0];
      this.assertGeneration(state, generation, signal);
      const s = runtime.controller.threads.get(state.threadId);
      const status = latest?.status || s?.status || 'idle';
      if (status === 'inProgress' && (latest?.id || s?.activeTurnId)) {
        state.phase = 'running';
        state.activeTurnId = latest?.id || s.activeTurnId;
        state.lastTurnId = state.activeTurnId;
      } else {
        state.activeTurnId = null;
        state.phase = 'idle';
      }
      this.persistLight(state);
    } catch (err) {
      this.assertGeneration(state, generation, signal);
      state.phase = 'uncertain';
    }
  }

  lastMessagesFor(state) {
    if (Array.isArray(state.lastEffectiveMessages)) return state.lastEffectiveMessages;
    try {
      const session = this.sessionOf(state.sessionId);
      if (typeof session?.deriveMessages === 'function') return session.deriveMessages();
    } catch {}
    return [];
  }

  /** Start a fresh Codex turn on the bound thread for pending inputs. */
  async submitNewTurn(state, pending, cwd, signal, exec) {
    const epoch = this.lifecycleEpoch;
    const runtime = state.runtime;
    const generation = state.generation;
    const snapshot = this.policy.read(state);
    cwd = snapshot.cwd;
    runtime.controller.config.sandbox = snapshot.mode;
    runtime.controller.config.workspaceRoots = [cwd];
    let durableGuard;
    const policyGuard = this.policy.threadSendGuard(state, snapshot, generation, signal);
    let submissionProc;
    let startSendAdmitted = false;
    const sendGuard = (method, params) => {
      policyGuard(method, params);
      if (method === 'turn/start') {
        if (!submissionProc || runtime.client.proc !== submissionProc) {
          throw new Error('codex-native-relay: app-server process changed before turn/start');
        }
        durableGuard();
      }
      if (params?.cwd !== undefined && params.cwd !== snapshot.cwd) throw policyChanged('The request cwd differs from the current child policy.');
      if (method === 'turn/start') {
        const expected = runtime.controller.sandboxPolicyObject(snapshot.cwd);
        if (JSON.stringify(params.sandboxPolicy) !== JSON.stringify(expected)
          || (snapshot.mode === 'read-only' && params.sandboxPolicy.type !== 'readOnly')
          || (snapshot.mode !== 'read-only' && (params.sandboxPolicy.type !== 'workspaceWrite'
            || JSON.stringify(params.sandboxPolicy.writableRoots) !== JSON.stringify(snapshot.writableRoots)))) {
          throw policyChanged('The request sandbox differs from the current child policy.');
        }
      }
      state.turnPolicy = snapshot;
      if (method === 'turn/start') {
        state.startAdmission = state.inflightOp;
        state.inflightTransport = { client: runtime.client, generation: runtime.client.generation, proc: runtime.client.proc };
      }
      state.finalText = null;
      state.finalTurnId = null;
      state.authority = undefined;
      if (method === 'turn/start') startSendAdmitted = true;
    };
    const text = pending.map((p) => p.text).join('\n\n');
    const ids = pending.map((p, i) => p.id || `anon-${i}-${state.processedCount}`);
    const latestTurns = await listRecentTurns(runtime, state.threadId, 1);
    this.assertGeneration(state, generation, signal);
    const expectedPrevTurnId = latestTurns[0]?.id || state.lastTurnId || undefined;
    const clientId = batchIdOf(ids, 'start');
    const { proc: capturedProc, identity: serverProcess } = await this.captureServerProcess(runtime);
    submissionProc = capturedProc;

    // Persist submission intent BEFORE RPC (write-ahead).
    this.setInflightOp(state, {
      kind: 'start',
      clientId,
      text,
      messageIds: ids,
      expectedPrevTurnId: expectedPrevTurnId || null,
      expectedTurnId: null,
      startedAt: Date.now(),
      serverProcess,
    });
    this.markIdsProcessed(state, ids);
    state.phase = 'running';
    state.turnAbortCtrl = new AbortController();
    const turnSignal = signal
      ? AbortSignal.any([signal, state.turnAbortCtrl.signal])
      : state.turnAbortCtrl.signal;
    try {
      await this.persistDurable(state, { flush: true, guard: () => this.policy.guard(state, snapshot, generation, signal) });
      durableGuard = this.store.captureDurableGuard(state);
    } catch (err) {
      this.assertLifecycle(epoch);
      this.clearInflightOp(state);
      this.unmarkIds(state, ids.filter((id) => !state.cancelledInputIds.has(id)));
      state.phase = 'idle';
      throw err;
    }
    try {
      this.assertGeneration(state, generation, turnSignal);
    } catch (err) {
      this.assertLifecycle(epoch);
      // The intent was recorded but no RPC was sent. Consume cancelled inputs
      // without leaving a fictitious uncertain submission to reconcile.
      this.rememberCancelledInputs(state);
      this.clearInflightOp(state);
      throw err;
    }

    let turnId;
    try {
      turnId = await runtime.controller.startTurnForThread(state.threadId, {
        prompt: text,
        cwd,
        signal: turnSignal,
        clientUserMessageId: clientId,
        timeoutMs: this.rpcTimeoutMs,
        sendGuard,
      }, { agent: exec?.agent });
    } catch (err) {
      this.assertLifecycle(epoch);
      if (!startSendAdmitted) {
        // The send guard never completed, so cancellation cannot leave a
        // fictitious submission even when the controller marks the RPC sent.
        this.clearInflightOp(state);
      } else {
        // Retain transport evidence even if cancellation fences this generation.
        const transport = state.inflightTransport || { client: runtime.client, generation: err?.turnRpcGeneration };
        state.inflightTransport = err?.turnRpcSent === true && transportMayStillReceive(runtime, transport)
          ? transport : undefined;
      }
      this.assertGeneration(state, generation, turnSignal);
      state.startAdmission = undefined;
      const cls = startSendAdmitted ? classifyRpcFailure(err, turnSignal, 'start') : 'rejected';
      if (cls === 'confirmed-start') {
        turnId = err.turnId;
        this.clearInflightOp(state);
        state.turnsOnThread = (state.turnsOnThread || 0) + 1;
        state.turnSeq += 1;
        state.activeTurnId = turnId;
        state.lastTurnId = turnId;
        state.phase = 'running';
        this.store.persist(state).catch(() => {});
        return turnId;
      }
      if (cls === 'rejected') {
        // Proven not accepted by server.
        this.unmarkIds(state, ids);
        this.clearInflightOp(state);
        state.phase = 'idle';
        this.store.persist(state).catch(() => {});
        throw err;
      }
      // Ambiguous failure: reconcile immediately before deciding anything.
      const transportAlive = transportMayStillReceive(runtime, state.inflightTransport)
        || this.retiredTransportPending(state.sessionId);
      const persistedAlive = transportAlive ? false : await this.serverProcessMayStillReceive(state);
      const rec = await reconcileInflightOp(runtime, state.threadId, state.inflightOp, {
        cwd, signal: null, mayStillReceive: transportAlive || persistedAlive,
      });
      this.assertGeneration(state, generation, turnSignal);
      if (rec.outcome === 'confirmed') {
        turnId = rec.turnId;
        this.clearInflightOp(state);
        state.turnsOnThread = (state.turnsOnThread || 0) + 1;
        state.turnSeq += 1;
        state.activeTurnId = turnId;
        state.lastTurnId = turnId;
        state.phase = 'running';
        this.store.persist(state).catch(() => {});
        return turnId;
      }
      if (rec.outcome === 'not_submitted') {
        this.unmarkIds(state, ids);
        this.clearInflightOp(state);
        state.phase = 'idle';
        this.store.persist(state).catch(() => {});
        // If caller cancelled, surface abort below rather than retrying a new turn.
        if (signal?.aborted || state.abortRequested) return null;
        throw err;
      }
      // Still uncertain: keep processedIds marked (avoid blind duplicate), keep inflightOp.
      state.phase = 'uncertain';
      state.inflightOp = { ...state.inflightOp, turnId: undefined };
      this.store.persist(state).catch(() => {});
      return undefined;
    }
    this.assertGeneration(state, generation, turnSignal);
    state.startAdmission = undefined;

    // turn/start returned normally; clear write-ahead intent.
    this.clearInflightOp(state);
    // Old cancellation tombstones stay consumed when new work starts.
    this.markIdsProcessed(state, state.cancelledInputIds);
    state.cancelledInputIds.clear();
    state.cancellationGeneration = undefined;
    state.currentTurnStartedAt = Date.now();
    state.uncertainSince = 0;
    state.turnSeq += 1;
    state.turnsOnThread = (state.turnsOnThread || 0) + 1;
    state.activeTurnId = turnId;
    state.lastTurnId = turnId;
    state.phase = 'running';
    this.ensureDurableBound(state);
    this.store.persist(state).catch(() => {});
    return turnId;
  }

  /**
   * Attempt to steer pending lead messages into turnId.
   * Returns:
   *  - { delivered: true }
   *  - { retryIdle: true }  when steer was proven not delivered because the target
   *    turn finished/never ran; pending messages remain unprocessed so the loop
   *    immediately submits them as a new turn on the same thread.
   *  - { uncertain: true }  when outcome could not be confirmed and must not be resent.
   */
  async submitSteer(state, pending, targetTurnId, signal) {
    const epoch = this.lifecycleEpoch;
    const runtime = state.runtime;
    const generation = state.generation;
    const snapshot = this.policy.read(state);
    let durableGuard;
    const sendGuard = (method) => {
      this.policy.guard(state, snapshot, generation, signal);
      if (method === 'turn/steer') durableGuard();
    };
    const text = pending.map((p) => p.text).join('\n\n');
    const ids = pending.map((p, i) => p.id || `anon-steer-${i}-${state.processedCount}`);
    const clientId = batchIdOf(ids, 'steer');

    this.setInflightOp(state, {
      kind: 'steer',
      clientId,
      text,
      messageIds: ids,
      expectedTurnId: targetTurnId,
      startedAt: Date.now(),
    });
    this.markIdsProcessed(state, ids);
    state.turnAbortCtrl = new AbortController();
    const turnSignal = signal
      ? AbortSignal.any([signal, state.turnAbortCtrl.signal])
      : state.turnAbortCtrl.signal;
    // Both submission paths require one durable write-ahead copy before RPC.
    try {
      await this.persistDurable(state, { flush: true, guard: sendGuard });
      durableGuard = this.store.captureDurableGuard(state);
    } catch (err) {
      this.assertLifecycle(epoch);
      this.clearInflightOp(state);
      this.unmarkIds(state, ids.filter((id) => !state.cancelledInputIds.has(id)));
      throw err;
    }
    try {
      this.assertGeneration(state, generation, turnSignal);
    } catch (err) {
      this.assertLifecycle(epoch);
      this.rememberCancelledInputs(state);
      this.clearInflightOp(state);
      throw err;
    }

    let steerErr = null;
    try {
      await runtime.controller.steer(state.threadId, text, turnSignal, {
        expectedTurnId: targetTurnId,
        clientUserMessageId: clientId,
        timeoutMs: this.rpcTimeoutMs,
        sendGuard,
      });
    } catch (err) {
      steerErr = err;
    }
    this.assertGeneration(state, generation, turnSignal);

    if (!steerErr) {
      this.clearInflightOp(state);
      this.store.persist(state).catch(() => {});
      return { delivered: true };
    }

    const cls = classifyRpcFailure(steerErr, turnSignal, 'steer');
    const conflict = isConflictOrNoActiveError(steerErr);

    if (cls === 'rejected') {
      this.clearInflightOp(state);
      // Proven non-delivery (either turn ended/mismatched, or other JSON-RPC error).
      // Unmark and if turn finished fall through to start a fresh turn for these messages.
      this.unmarkIds(state, ids);
      this.store.persist(state).catch(() => {});
      const report = runtime.controller.report(state.threadId, targetTurnId);
      const s = runtime.controller.threads?.get?.(state.threadId);
      const targetStillRunning = (s && (s.activeTurnId === targetTurnId) && s.status === 'inProgress')
        || report?.status === 'inProgress';
      if (conflict || !targetStillRunning) {
        return { retryIdle: true };
      }
      // Server explicitly rejected while turn is still running (e.g. non-steerable kind):
      // do not loop forever; throw error to fail the step cleanly.
      throw steerErr;
    }

    // Ambiguous failure (timeout / process exit / abort): reconcile before any resend.
    // Only reconcile if we did not abort intentionally for user cancellation.
    const rec = await reconcileInflightOp(runtime, state.threadId, state.inflightOp, {
      cwd: state.header?.cwd,
      signal: null,
    });
    this.assertGeneration(state, generation, turnSignal);
    if (rec.outcome === 'confirmed') {
      this.clearInflightOp(state);
      this.store.persist(state).catch(() => {});
      return { delivered: true };
    }
    if (rec.outcome === 'not_submitted') {
      this.unmarkIds(state, ids);
      this.clearInflightOp(state);
      this.store.persist(state).catch(() => {});
      if (signal?.aborted || state.abortRequested) return { cancelled: true };
      return { retryIdle: true };
    }

    // Cannot confirm delivery and cannot prove non-delivery: stay uncertain.
    state.phase = 'uncertain';
    this.store.persist(state).catch(() => {});
    return { uncertain: true, error: String(steerErr?.message || steerErr) };
  }

  async step({ sessionId, messages, exec, visibleTools, hiddenToolsVisible }) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    const id = String(sessionId || '');
    if (!id) throw new Error('codex_relay_step requires a child session id');
    this.verifyChild(id, exec);
    const admittedState = this.ensureSession(id);
    const receipt = admittedState.adapterCallReceipt;
    const genAtAdmission = admittedState.generation;
    const sessionAtAdmission = this.sessionOf(id);
    const admittedMessages = [...(messages || sessionAtAdmission?.deriveMessages?.() || [])];
    const admittedInputs = selectAgentInputs(admittedMessages);
    admittedState.pendingStepInputs.add(admittedInputs);
    const signalAtAdmission = exec?.signal;
    const turnAtAdmission = this.dshTurnOf(sessionAtAdmission);
    const onAbort = () => {
      if (!this.disposed && epoch === this.lifecycleEpoch) {
        this.observeCancellation(admittedState, 'relay tool signal aborted', { messages: admittedMessages, turn: turnAtAdmission });
      }
    };
    signalAtAdmission?.addEventListener('abort', onAbort, { once: true });
    if (signalAtAdmission?.aborted) onAbort();

    return this.withChildLock(id, async () => {
      this.assertLifecycle(epoch);
      const state = this.ensureSession(id);
      state.toolCalls += 1;
      state.updatedAt = new Date().toISOString();
      const effectiveTools = visibleTools || (Array.isArray(state.toolNames) && state.toolNames.length ? state.toolNames : ['codex_relay_step']);
      const hiddenVisible = hiddenToolsVisible || {};
      for (const [name, visible] of Object.entries(hiddenVisible)) {
        if (visible) throw new Error(`codex_relay_step refusing to run: hidden tool "${name}" is visible to the relay child`);
      }
      if (effectiveTools.some((name) => name !== 'codex_relay_step')) {
        throw new Error(`codex_relay_step refusing to run: relay child sees non-relay tools: ${effectiveTools.join(', ')}`);
      }

      const session = this.sessionOf(id);
      if (state.liveSession && state.liveSession !== session) {
        state.authority = undefined;
        state.loadedFromStore = false;
      }
      state.liveSession = session;
      const effectiveMessages = messages || (typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []);
      state.lastEffectiveMessages = effectiveMessages;
      let cwd;
      const signal = exec?.signal;
      const genAtEntry = genAtAdmission;

      try {
        await this.hydrateState(state);
        this.assertGeneration(state, genAtEntry, signal);
        const policy = this.policy.read(state);
        cwd = policy.cwd;
        state.header = this.sessionHeader(id);
        const runtime = this.ensureRuntime(id);
        runtime.controller.config.sandbox = policy.mode;
        runtime.controller.config.workspaceRoots = [cwd];

        if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, state.lastTurnId);

        // If child was previously stopped (phase 'aborted'), new un-cancelled input
        // can continue it on the same Codex thread; without new input keep it aborted.
        if (state.phase === 'aborted' && !state.threadId) {
          const pendingAfterStop = this.pendingInputs(state, effectiveMessages).pending;
          if (!pendingAfterStop.length && state.phase === 'aborted' && !state.inflightOp) {
            state.lastResult = {
              status: 'aborted',
              text: state.finalText || 'Codex turn was interrupted.',
              threadId: state.threadId || undefined,
              turnId: state.lastTurnId || undefined,
            };
            this.markAuthority(state);
            return state.lastResult;
          }
          state.phase = 'idle';
        }

        if (state.policyStopPending && !await this.stopForPolicyChange(state, runtime, cwd, signal)) {
          if (!state.uncertainSince) state.uncertainSince = Date.now();
          if (Date.now() - state.uncertainSince > this.uncertainBudgetMs) return {
            status: 'failed', text: 'The previous policy turn could not be confirmed stopped within the reconciliation budget. New input remains pending.',
            threadId: state.threadId || undefined, turnId: state.lastTurnId || undefined,
          };
          return this.uncertainResult(state);
        }

        // Reconcile uncertain phase or write-ahead inflight intent first.
        if (state.phase === 'uncertain' || state.inflightOp || state.interruptPending) {
          if (!state.uncertainSince) state.uncertainSince = Date.now();
          await this.reconcilePendingState(state, runtime, cwd, null);
          this.assertGeneration(state, genAtEntry, signal);
          if (state.interruptPending) {
            state.pendingInterruptPromise = this.confirmInterruption(state, state.activeTurnId || state.lastTurnId);
            const confirmation = await state.pendingInterruptPromise;
            this.assertGeneration(state, genAtEntry, signal);
            state.interruptPending = !confirmation.stopped;
            state.phase = confirmation.stopped ? 'aborted' : 'uncertain';
            if (confirmation.stopped) {
              state.activeTurnId = null;
              state.finalText = 'Codex turn was interrupted.';
              await this.persistDurable(state, { flush: true });
              this.assertGeneration(state, genAtEntry, signal);
            }
          }
          if (state.phase === 'uncertain') {
            if (Date.now() - state.uncertainSince > this.uncertainBudgetMs) {
              const msg = state.interruptPending
                ? 'Codex stop could not be confirmed within the reconciliation budget. No new instructions were sent. Restore connectivity or inspect Codex before retrying stop confirmation.'
                : 'Codex submission could not be confirmed within the reconciliation budget. No duplicate request was sent. The unconfirmed operation remains recorded; inspect Codex and retry when its delivery can be determined.';
              state.phase = 'failed';
              state.lastResult = { status: 'failed', text: msg };
              this.store.persist(state).catch(() => {});
              return { status: 'failed', text: msg, threadId: state.threadId || undefined, turnId: state.lastTurnId || undefined };
            }
            return this.uncertainResult(state);
          }
        }

        if (state.threadId) {
          await this.resumeBoundThread(state, runtime, cwd, null);
          this.assertGeneration(state, genAtEntry, signal);
          if (!await this.recoverAuthority(state, runtime, signal)) {
            if (!state.uncertainSince) state.uncertainSince = Date.now();
            if (Date.now() - state.uncertainSince > this.uncertainBudgetMs) {
              return { status: 'failed', text: 'Codex turn history could not be verified within the reconciliation budget.', threadId: state.threadId };
            }
            return this.uncertainResult(state);
          }
        }
        state.uncertainSince = 0;

        // Unified bounded action loop for one relay step:
        // Each iteration either waits on an active turn, steers pending input into
        // an active turn (falling back to a fresh turn when the turn completed),
        // or starts a fresh turn on the bound thread. At most two turn-start
        // attempts per tool call so a single call cannot spawn unbounded turns.
        let startAttempts = 0;
        let steerRounds = 0;
        for (let iter = 0; iter < 12; iter += 1) {
          this.assertGeneration(state, genAtEntry, signal);
          if (signal?.aborted || state.abortRequested) {
            return this.finishAbortedStep(state, state.activeTurnId || state.lastTurnId);
          }
          // If DSH has unclaimed `next-turn` user messages (plain Enter in Web UI),
          // yield this DSH turn immediately so DSH loop claims them and steers them
          // into the running Codex turn without waiting for it to finish.
          const agentInbox = exec?.agent?.inbox;
          if (agentInbox && Array.isArray(agentInbox.nextTurn) && agentInbox.nextTurn.some((m) => {
            const kind = m?.source?.kind;
            return kind === undefined || kind === 'user' || kind === 'agent-message';
          })) {
            state.lastResult = {
              status: 'yield-turn',
              text: 'Yielding turn to deliver your queued message to the running Codex worker.',
              threadId: state.threadId || undefined,
            };
            this.markAuthority(state);
            return state.lastResult;
          }

          let activeTurnId = await this.findActiveTurnId(state, runtime, cwd);
          this.assertGeneration(state, genAtEntry, signal);

          if (!activeTurnId) {
            state.activeTurnId = null;
            if (state.phase === 'running') state.phase = 'idle';
            const pendingNow = this.pendingInputs(state, effectiveMessages).pending;
            if (!pendingNow.length) {
              // Nothing new from the lead: if we are already idle after an active
              // turn this call steered/waited on, report that turn's settled outcome.
              if (state.lastTurnId && state.phase !== 'aborted') {
                const report = runtime.controller.report(state.threadId, state.lastTurnId);
                if (report && report.status && report.status !== 'inProgress') {
                  return await this.finishStepSnapshot(state, report, signal);
                }
              }
              return this.idleSnapshot(state, cwd);
            }
            if (startAttempts >= 2) {
              // Started turns twice already in this single tool call and still have
              // unsubmitted lead input: return running if a turn is active, else
              // return last known result so DSH loop admits inbox without spinning.
              const report = state.lastTurnId ? runtime.controller.report(state.threadId, state.lastTurnId) : null;
              if (report && report.status === 'inProgress') return await this.finishStepSnapshot(state, report, signal);
              return {
                status: 'running',
                threadId: state.threadId || undefined,
                turnId: state.lastTurnId || undefined,
                progress: state.finalText || '',
                note: 'additional lead messages queued for next relay step',
              };
            }
            state.header.cwd = cwd;
            if (!state.threadId) {
              const creationPolicy = this.policy.read(state);
              runtime.controller.config.sandbox = creationPolicy.mode;
              runtime.controller.config.workspaceRoots = [creationPolicy.cwd];
              const threadId = await runtime.controller.startThread({ cwd: creationPolicy.cwd,
                sendGuard: this.policy.threadSendGuard(state, creationPolicy, genAtEntry, signal),
              }, { agent: exec?.agent });
              this.assertLifecycle(epoch);
              state.threadId = threadId;
              state.turnsOnThread = 0;
              this.ensureDurableBound(state);
              this.assertGeneration(state, genAtEntry, signal);
            }
            startAttempts += 1;
            const turnId = await this.submitNewTurn(state, pendingNow, cwd, signal, exec);
            this.assertGeneration(state, genAtEntry, signal);
            if (state.phase === 'uncertain') return this.uncertainResult(state);
            if (!turnId) {
              if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, state.lastTurnId);
              return this.uncertainResult(state);
            }
            state.lastTurnId = turnId;
            await this.waitSlice(state, turnId, signal);
            this.assertGeneration(state, genAtEntry, signal);
            if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, turnId);
            const report = runtime.controller.report(state.threadId, turnId);
            if (report.status === 'inProgress' || report.status === 'waitingForInput') {
              return await this.finishStepSnapshot(state, report, signal);
            }
            // Turn finished within slice; record its final text/status before
            // checking whether unsubmitted lead input should start another turn.
            const unsubmitted = this.pendingInputs(state, effectiveMessages).pending;
            if (unsubmitted.length && report.status !== 'completed') {
              // Turn ended interrupted/failed but new un-cancelled lead input arrived:
              // continue on the same thread for the new input instead of aborting the child.
              state.activeTurnId = null;
              state.phase = 'idle';
              state.finalText = state.finalText || cleanFinalText(report);
              continue;
            }
            if (!unsubmitted.length) return await this.finishStepSnapshot(state, report, signal);
            state.activeTurnId = null;
            state.phase = report.status === 'completed' ? 'completed' : state.phase;
            state.finalText = cleanFinalText(report);
            continue;
          }

          // There is an active turn on this child. Do not start a parallel turn.
          state.phase = 'running';
          state.activeTurnId = activeTurnId;
          state.lastTurnId = activeTurnId;
          const pendingNow = this.pendingInputs(state, effectiveMessages).pending;
          if (pendingNow.length) {
            if (steerRounds >= 4) {
              // Too many rapid turn completions during steering in one tool call;
              // hand control back to DSH loop so inbox is admitted cleanly.
              await this.waitSlice(state, activeTurnId, signal);
              this.assertGeneration(state, genAtEntry, signal);
              return await this.finishStepSnapshot(state, runtime.controller.report(state.threadId, activeTurnId), signal);
            }
            steerRounds += 1;
            const sr = await this.submitSteer(state, pendingNow, activeTurnId, signal);
            this.assertGeneration(state, genAtEntry, signal);
            if (sr.cancelled || signal?.aborted || state.abortRequested) {
              return this.finishAbortedStep(state, activeTurnId);
            }
            if (sr.uncertain) return this.uncertainResult(state);
            if (sr.retryIdle) {
              // Target turn completed before steer landed; loop immediately to
              // re-discover active turn or start a new turn for unsubmitted input.
              continue;
            }
          }

          await this.waitSlice(state, activeTurnId, signal);
          this.assertGeneration(state, genAtEntry, signal);
          if (signal?.aborted || state.abortRequested) {
            return this.finishAbortedStep(state, activeTurnId);
          }
          const report = runtime.controller.report(state.threadId, activeTurnId);
          if (report.status === 'inProgress' || report.status === 'waitingForInput') {
            return await this.finishStepSnapshot(state, report, signal);
          }
          // Turn completed during this slice: return its outcome unless lead input
          // arrived and was not yet steered (or turn was interrupted/failed while new
          // un-cancelled lead input exists), in which case loop to deliver it now.
          const remainingAfter = this.pendingInputs(state, effectiveMessages).pending;
          if (remainingAfter.length && (report.status !== 'completed' || steerRounds < 4)) {
            state.activeTurnId = null;
            state.finalText = cleanFinalText(report);
            continue;
          }
          return await this.finishStepSnapshot(state, report, signal);
        }

        const fallbackReport = state.lastTurnId ? runtime.controller.report(state.threadId, state.lastTurnId) : null;
        if (fallbackReport) return await this.finishStepSnapshot(state, fallbackReport, signal);
        return this.idleSnapshot(state, cwd);
      } catch (err) {
        this.assertLifecycle(epoch);
        if (err?.name === 'RelaySuspendedError') throw err;
        // Only treat errors as cancellation when the signal was actually aborted
        // or an abort was explicitly requested on this generation. A stale
        // state.phase==='aborted' from a PREVIOUS turn must never mask a genuine
        // submission error for new post-stop instructions.
        if (state.generation !== genAtEntry || signal?.aborted || state.abortRequested || (err?.name === 'AbortError' && state.phase === 'aborted')) {
          return this.finishAbortedStep(state, state.lastTurnId);
        }
        if (err?.name === 'RelayPolicyChangedError') {
          state.authority = undefined;
          if (state.policyStopPending && state.runtime) {
            await this.stopForPolicyChange(state, state.runtime, cwd, signal).catch(() => {});
          }
          throw err;
        }
        if (state.phase !== 'uncertain') {
          state.phase = 'failed';
          state.lastResult = { status: 'failed', error: String(err?.message || err) };
          this.store.persist(state).catch(() => {});
        }
        throw err;
      }
    }).then((result) => {
      this.assertLifecycle(epoch);
      if (receipt && admittedState.adapterCallReceipt === receipt && result?.status === 'failed' && !this.adapterSnapshot(id)) {
        // A failed recovery operation cannot certify the worker's terminal state.
        // Keep its exact result on the current call receipt so the adapter stops.
        receipt.operationFailure = Object.freeze(Object.fromEntries(
          ['threadId', 'turnId', 'status', 'text'].map((key) => [key, result[key]])));
      }
      return result;
    }).finally(() => {
      if (!this.disposed && epoch === this.lifecycleEpoch && receipt && admittedState.adapterCallReceipt === receipt && receipt.session === this.sessionOf(id)) {
        receipt.finished = true;
        receipt.runtime = admittedState.runtime;
        receipt.controller = admittedState.runtime?.controller;
        receipt.clientGeneration = admittedState.runtime?.client?.generation;
      }
      signalAtAdmission?.removeEventListener('abort', onAbort);
      admittedState.pendingStepInputs.delete(admittedInputs);
    });
  }

  async findActiveTurnId(state, runtime, cwd) {
    if (!state.threadId) return null;
    await this.resumeBoundThread(state, runtime, cwd, null);
    const s = runtime.controller.threads.get(state.threadId);
    if (s?.status === 'inProgress' && (s.activeTurnId || s.turnId)) return s.activeTurnId || s.turnId;
    // Only query server when local controller believes thread is idle but we
    // recently considered it running (e.g. after resume or missed notification).
    if (state.phase === 'running' || state.activeTurnId) {
      const latest = await runtime.controller.getServerLatestTurn(state.threadId, 4000);
      if (latest?.status === 'inProgress') return latest.id;
    }
    return null;
  }

  idleSnapshot(state, cwd) {
    const text = state.finalText && state.finalTurnId === state.lastTurnId ? state.finalText
      : (state.phase === 'aborted' ? 'Codex turn was interrupted.' : cleanFinalText(state.lastResult || {}));
    const status = state.phase === 'failed'
      ? 'failed'
      : (state.phase === 'aborted' ? 'aborted' : 'completed');
    const out = {
      status,
      text,
      threadId: state.threadId || undefined,
      turnId: state.lastTurnId || undefined,
      cwd,
      sandbox: this.effectiveSandbox(state.sessionId),
    };
    state.lastResult = out;
    this.markAuthority(state);
    this.persistLight(state);
    return out;
  }

  async confirmInterruption(state, turnId) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    const runtime = state.runtime;
    const tid = state.threadId;
    const local = runtime?.controller?.threads?.get?.(tid);
    const targetTurn = local?.activeTurnId
      || (local?.status === 'inProgress' ? local.turnId : null)
      || turnId || state.activeTurnId || state.lastTurnId;
    if (!tid || (!targetTurn && !state.inflightOp && !state.turnsOnThread)) return { stopped: true };
    if (typeof runtime?.client?.call !== 'function') return { stopped: false, error: 'Codex state cannot be queried to confirm stopping.' };

    // An interrupt acknowledgement is only a request receipt. Read authoritative
    // server state afterwards instead of trusting the controller's local status.
    const budget = Math.max(1, Math.min(6000, this.rpcTimeoutMs));
    const generation = state.generation;
    let active = true;
    const current = () => !this.disposed && !this.suspended && epoch === this.lifecycleEpoch
      && active && state.generation === generation && state.interruptPending;
    let timer;
    const run = async () => {
      const call = (method, params) => runtime.client.call(method, params, budget, null);
      if (targetTurn) {
        try { await call('turn/interrupt', { threadId: tid, turnId: targetTurn }); } catch {}
      }
      if (!current()) return { stopped: false };
      let result = await call('thread/turns/list', { threadId: tid, limit: 1, sortDirection: 'desc', itemsView: 'full' });
      if (!current()) return { stopped: false };
      if (!Array.isArray(result?.data)) return { stopped: false };
      let latest = result.data[0];
      if (latest?.status === 'inProgress' && latest.id !== targetTurn) {
        try { await call('turn/interrupt', { threadId: tid, turnId: latest.id }); } catch {}
        if (!current()) return { stopped: false };
        result = await call('thread/turns/list', { threadId: tid, limit: 1, sortDirection: 'desc', itemsView: 'full' });
        if (!current()) return { stopped: false };
        if (!Array.isArray(result?.data)) return { stopped: false };
        latest = result.data[0];
      }
      const terminal = latest && ['completed', 'failed', 'interrupted', 'aborted', 'error'].includes(latest.status);
      return { stopped: Boolean(terminal && !state.inflightOp), latest };
    };
    const outcome = await Promise.race([
      run().catch((err) => ({ stopped: false, error: String(err?.message || err) })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ stopped: false, error: 'Codex stop confirmation timed out.' }), budget); }),
    ]);
    active = false;
    clearTimeout(timer);
    this.assertLifecycle(epoch);
    if (outcome.stopped && local && outcome.latest) {
      local.status = outcome.latest.status;
      local.activeTurnId = null;
      local.turnId = outcome.latest.id;
      if (local.lastTurnStatuses) local.lastTurnStatuses[outcome.latest.id] = outcome.latest.status;
    }
    return outcome;
  }

  async finishAbortedStep(state, turnId) {
    this.assertLive();
    const epoch = this.lifecycleEpoch;
    const generation = state.generation;
    if (state.phase === 'aborted' && !state.interruptPending && !state.inflightOp
      && state.cancellationGeneration === generation) {
      return {
        status: 'aborted',
        text: state.finalText || 'Codex turn was interrupted.',
        threadId: state.threadId || undefined,
        turnId: turnId || state.lastTurnId || undefined,
        ...(state.cancellationPersistenceError ? { persistenceError: state.cancellationPersistenceError } : {}),
      };
    }
    if (state.cancellationGeneration !== state.generation) {
      this.rememberCancelledInputs(state);
      state.cancellationGeneration = state.generation;
    }
    state.interruptPending = true;
    state.phase = 'uncertain';
    const persistCancellation = async () => {
      await this.saveCancellation(state);
      this.assertLifecycle(epoch);
      if (!state.threadId) return;
      try {
        await this.persistDurable(state, { flush: true });
      } catch (err) {
        this.assertLifecycle(epoch);
        state.cancellationPersistenceError = String(err?.message || err);
        this.logger?.warn?.(`codex-native-relay: cancellation state could not be persisted: ${state.cancellationPersistenceError}`);
      }
    };
    // Save the cancellation tombstones before awaiting any stop confirmation,
    // so a host crash while the server is unreachable cannot revive old input.
    await persistCancellation();
    this.assertLifecycle(epoch);
    if (state.generation !== generation) return this.uncertainResult(state);
    state.pendingInterruptPromise = this.confirmInterruption(state, turnId);
    const confirmation = await state.pendingInterruptPromise;
    this.assertLifecycle(epoch);
    if (state.generation !== generation) return this.uncertainResult(state);
    state.interruptPending = !confirmation.stopped;
    state.phase = confirmation.stopped ? 'aborted' : 'uncertain';
    if (confirmation.stopped) {
      state.activeTurnId = null;
      state.policyStopPending = false;
      state.turnPolicy = undefined;
      state.finalText = 'Codex turn was interrupted.';
    }
    state.abortRequested = false;
    state.turnAbortCtrl = null;
    const out = {
      status: state.phase,
      text: confirmation.stopped
        ? 'Codex turn was interrupted.'
        : 'Codex stop has not been confirmed. No new instructions will be sent until the worker is confirmed stopped.',
      threadId: state.threadId || undefined,
      turnId: turnId || state.lastTurnId || undefined,
      ...(state.cancellationPersistenceError ? { persistenceError: state.cancellationPersistenceError } : {}),
    };
    state.lastResult = out;
    await persistCancellation();
    return out;
  }

  uncertainResult(state) {
    const out = {
      status: 'uncertain',
      text: state.interruptPending
        ? 'Codex stop has not been confirmed; new instructions are held until its stopped state can be verified.'
        : 'Previous Codex submission could not be confirmed and was not retried blindly; retry the relay step to re-check server state.',
      threadId: state.threadId || undefined,
      turnId: state.lastTurnId || undefined,
    };
    state.lastResult = out;
    return out;
  }

  async finishStepSnapshot(state, report, signal) {
    const generation = state.generation;
    if (signal?.aborted || state.abortRequested) {
      return this.finishAbortedStep(state, report?.turn_id || state.lastTurnId);
    }
    const answered = await this.drainBlockingQuestions(state.sessionId, report.turn_id || state.activeTurnId || state.lastTurnId, signal);
    this.assertGeneration(state, generation, signal);
    if (answered) {
      report = state.runtime.controller.report(state.threadId, report.turn_id);
    }
    if (report.status === 'inProgress' || report.status === 'waitingForInput') {
      state.phase = 'running';
      state.updatedAt = new Date().toISOString();
      const out = {
        status: report.status === 'waitingForInput' ? 'waitingForInput' : 'running',
        threadId: state.threadId,
        turnId: report.turn_id || state.lastTurnId || undefined,
        progress: report.latest_message || 'Codex is running tools and reasoning...',
        turnsOnThread: state.turnsOnThread || 1,
      };
      if (typeof report.commands_run === 'number') out.commandsRun = report.commands_run;
      if (Array.isArray(report.changed_files) && report.changed_files.length) out.changedFiles = report.changed_files.slice(0, 10);
      if (!state.currentTurnStartedAt) state.currentTurnStartedAt = Date.now();
      out.elapsedMs = Date.now() - state.currentTurnStartedAt;
      state.lastResult = out;
      this.markAuthority(state);
      this.persistLight(state);
      return out;
    }
    state.activeTurnId = null;
    state.abortRequested = false;
    // Keep cancelledInputIds until new un-cancelled work is submitted; pendingInputs
    // already ignores cancelled ids. Reset only when a new turn actually starts.
    if (report.status === 'completed') state.phase = 'completed';
    else if (report.status === 'interrupted' || report.status === 'aborted') state.phase = 'aborted';
    else state.phase = 'failed';
    state.finalText = cleanFinalText(report);
    state.finalTurnId = report.turn_id || state.lastTurnId || null;
    state.lastTurnId = state.finalTurnId;
    state.updatedAt = new Date().toISOString();
    const out = {
      status: state.phase === 'completed' ? 'completed' : state.phase === 'aborted' ? 'aborted' : 'failed',
      text: state.finalText,
      threadId: state.threadId,
      turnId: report.turn_id || state.lastTurnId || undefined,
      codexStatus: report.status,
      cwd: report.cwd,
      turnsOnThread: state.turnsOnThread || 1,
      commandsRun: report.commands_run || 0,
      changedFiles: report.changed_files || [],
    };
    state.lastResult = out;
    this.markAuthority(state);
    this.store.persist(state).catch(() => {});
    return out;
  }

  recordFinal(sessionId, text) {
    this.assertLive();
    const state = this.ensureSession(sessionId);
    state.displayText = text;
    state.updatedAt = new Date().toISOString();
    this.persistLight(state);
    return state;
  }

  report() {
    return {
      schemaVersion: 2,
      relayAbiVersion: 1,
      preset: this.preset,
      subagentTool: this.subagentTool,
      sessions: [...this.sessions.values()].map((state) => this.serializableState(state)),
      updatedAt: new Date().toISOString(),
    };
  }

  serializableState(state) {
    return {
      schemaVersion: 2,
      relayAbiVersion: state.relayAbiVersion,
      sessionId: state.sessionId,
      phase: state.phase,
      adapterCalls: state.adapterCalls,
      toolCalls: state.toolCalls,
      toolNames: state.toolNames,
      header: state.header,
      threadId: state.threadId || undefined,
      durableBound: Boolean(state.durableBound),
      activeTurnId: state.activeTurnId || undefined,
      lastTurnId: state.lastTurnId || undefined,
      turnSeq: state.turnSeq,
      turnsOnThread: state.turnsOnThread || 0,
      processedIds: [...state.processedIds].slice(-2000),
      cancelledInputIds: [...state.cancelledInputIds],
      interruptPending: Boolean(state.interruptPending),
      policyStopPending: Boolean(state.policyStopPending),
      processedCount: state.processedCount,
      inflightOp: state.inflightOp,
      finalText: state.finalText || undefined,
      finalTurnId: state.finalTurnId || undefined,
      result: state.lastResult || undefined,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  }

  persist(state) {
    return this.store.persist(state, { lightweight: false });
  }

  async releaseChild(sessionId) {
    const id = String(sessionId);
    const state = this.sessions.get(id);
    if (!state) return;
    // Only interrupt if a turn is actually running on the Codex thread; otherwise
    // just close our app-server runtime (preserving thread history on disk).
    if (state.phase === 'running' || state.inflightOp) {
      await this.abortChild(id, 'child session released').catch(() => {});
      this.assertLive();
    }
    if (state.runtime) {
      this.retireRuntime(state);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offEvents.splice(0)) {
      try { off(); } catch {}
    }
    for (const state of this.sessions.values()) {
      state.abortRequested = true;
      state.authority = undefined;
      state.inflightTransport = undefined;
      state.inflightProcessExit = undefined;
      state.generation = (state.generation || 0) + 1;
      try { state.turnAbortCtrl?.abort(new Error('broker disposed')); } catch {}
      this.wakeAll(state);
      if (state.runtime) {
        const tid = state.threadId;
        const turnId = state.activeTurnId || state.lastTurnId;
        if (tid && turnId && (state.phase === 'running' || state.inflightOp)) {
          try { state.runtime.controller.fireInterruptImmediate(tid, turnId); } catch {}
        }
        this.retireRuntime(state);
      }
    }
    this.locks.clear();
  }
}

function stateIndexToken(p, i) {
  return `${i}:${String(p.text || '').slice(0, 32)}`;
}

module.exports = { RelayBroker };
