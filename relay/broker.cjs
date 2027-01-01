'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PRESET_ID } = require('./constants.cjs');
const { assertDelegatedChild } = require('./identity.cjs');
const { selectAgentInputs } = require('./input.cjs');
const { createWorkerRuntime } = require('./worker-runtime.cjs');
const { RelayStateStore } = require('./store.cjs');
const {
  classifyRpcFailure,
  isConflictOrNoActiveError,
  batchIdOf,
  listRecentTurns,
  reconcileInflightOp,
} = require('./reconcile.cjs');

function isTerminalWorkerStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'interrupted' || status === 'aborted' || status === 'error';
}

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
    this.offEvents = [];
    this.store = new RelayStateStore({ stateDir: this.stateDir, ctx, logger, recordApi });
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
      s.processedCount = Number(snap.processedCount) || 0;
      s.finalText = snap.finalText || null;
      s.lastResult = snap.result || null;
      s.revision = Number(snap.revision) || 0;
      s.phase = snap.threadId ? (snap.finalText ? 'completed' : 'idle') : 'idle';
    }

    this.attachSessionListeners();
  }

  attachSessionListeners() {
    if (typeof this.ctx?.on !== 'function') return;
    const onEvent = (session, event) => {
      const id = session?.id === undefined ? undefined : String(session.id);
      if (!id || !this.sessions.has(id)) return;
      if (event?.type === 'turn/end' && event?.data?.reason?.kind === 'aborted') {
        const state = this.sessions.get(id);
        if (state.phase === 'running' || state.phase === 'uncertain' || state.inflightOp) {
          void this.abortChild(id, 'DSH turn aborted');
        }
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
    try { state.runtime.dispose(); } catch {}
    state.runtime = null;
    // If app-server was disposed after settle, the next turn will start a fresh
    // client and thread/resume from durable bindings.
  }

  notePreset(result) {
    this.preset = { ...this.preset, ...result };
  }

  noteSubagentTool(info) {
    this.subagentTool = {
      mounted: Boolean(info?.mounted),
      reused: Boolean(info?.reused),
      disabledRows: Array.isArray(info?.disabledRows) ? info.disabledRows : [],
      error: info?.error,
    };
  }

  sessionOf(sessionId) {
    const sessions = this.ctx?.get?.('sessions') ?? this.ctx?.sessions;
    return sessions?.get?.(sessionId) || undefined;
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
      processedCount: 0,
      inflightOp: undefined,
      abortRequested: false,
      generation: 0,
      loadedFromStore: false,
      lastPrompt: '',
      finalText: null,
      lastResult: null,
      turnAbortCtrl: null,
      runtime: null,
      wakeWaiters: new Set(),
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
    if (state.loadedFromStore) return state;
    const loaded = await this.store.loadForSession(state.sessionId);
    // Merge any in-memory state created by noteAdapterCall before first step.
    if (!state.threadId && loaded.threadId) state.threadId = loaded.threadId;
    state.durableBound = Boolean(state.durableBound || loaded.durableBound);
    state.turnsOnThread = Math.max(state.turnsOnThread || 0, loaded.turnsOnThread || 0);
    if (!state.lastTurnId) state.lastTurnId = loaded.lastTurnId;
    for (const pid of loaded.processedIds || []) state.processedIds.add(pid);
    state.processedCount = Math.max(state.processedCount || 0, loaded.processedCount || 0);
    if (!state.inflightOp && loaded.inflightOp) state.inflightOp = loaded.inflightOp;
    if (loaded.finalText) state.finalText = loaded.finalText;
    if (loaded.lastResult) state.lastResult = loaded.lastResult;
    state.revision = Math.max(state.revision || 0, loaded.revision || 0);
    if (state.threadId && state.phase === 'idle' && loaded.phase !== 'failed') {
      // Restored thread binding; active server status checked during step.
      if (state.phase !== 'completed') state.phase = state.finalText ? 'completed' : 'idle';
    }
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
    const state = this.ensureSession(sessionId);
    state.callSeq += 1;
    return {
      id: `relay-${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}-${state.callSeq}`,
      sequence: state.callSeq,
    };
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
    const configured = this.baseConfig.sandbox === 'read-only' ? 'read-only' : 'workspace-write';
    try {
      const policyService = this.ctx?.get?.('sandboxPolicy');
      const session = this.sessionOf(sessionId);
      const mode = policyService?.resolve?.(session ? { session } : undefined)?.mode
        || (session ? undefined : policyService?.defaultMode);
      if (mode === 'read-only') return 'read-only';
    } catch {}
    return configured;
  }

  ensureRuntime(sessionId) {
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
      },
      logger: this.logger,
      onEvent: (ev) => {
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
    return runtime;
  }

  verifyChild(sessionId, exec) {
    if (exec?.agent && String(exec.agent.id) !== String(sessionId)) {
      throw new Error('codex_relay_step identity mismatch between execution agent and broker session');
    }
    const header = this.sessionHeader(sessionId);
    assertDelegatedChild({ sessionId, header, expectedPreset: this.presetId });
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
        wakeTimer = setTimeout(finish, 50);
        wakeTimer.unref?.();
      };
      const onAbort = () => {
        // Signal path: fire-and-forget interrupt, state update happens in locked step.
        try { controller.fireInterruptImmediate(state.threadId, turnId); } catch {}
        finish();
      };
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
            if (!ev || (Number(ev.seq) || 0) <= baselineSeq) break;
            if (ev.type === 'agent/inbox/spliced'
              && (ev.data?.target === 'next-step' || ev.data?.target === 'next-turn')
              && Array.isArray(ev.data.inserted) && ev.data.inserted.length > 0) {
              const kind = ev.data.inserted[0]?.source?.kind;
              if (kind === undefined || kind === 'user' || kind === 'agent-message') found = true;
            }
          }
          if (found) {
            state.inboxWatermarkSeq = Number(session.seq) || baselineSeq;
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
  async abortChild(sessionId, reason) {
    const id = String(sessionId);
    const state = this.sessions.get(id);
    if (!state) return { interrupted: false, status: 'unknown' };

    // Synchronously raise generation fence and abort signal before any await.
    // Also remember which message ids were already being processed at the
    // moment the user asked to stop: if an unconfirmed steer is later found to
    // be undelivered, those pre-stop messages must NOT re-ignite a new turn on
    // their own (only messages arriving AFTER the stop should start work).
    state.abortRequested = true;
    state.cancelledInputIds = new Set(state.processedIds);
    state.generation = (state.generation || 0) + 1;
    try { state.turnAbortCtrl?.abort(new Error(reason || 'relay aborted')); } catch {}
    this.wakeAll(state);

    const runtime = state.runtime;
    const tid = state.threadId;
    const turnId = state.activeTurnId || state.inflightOp?.turnId || state.lastTurnId;
    if (runtime && tid) {
      try { runtime.controller.fireInterruptImmediate(tid, turnId); } catch {}
    }

    // Finalize state inside the child lock so a concurrent step cannot
    // overwrite 'aborted' back to 'completed' or start a new turn afterwards.
    await this.withChildLock(id, async () => {
      if (state.inflightOp) {
        // A submission whose outcome was never confirmed: do not claim idle.
        state.phase = 'uncertain';
        this.persistDurable(state).catch(() => {});
        return;
      }
      if (state.phase === 'running' && runtime && tid) {
        const res = await runtime.controller.interruptExpectedTurn(tid, turnId, null).catch(() => ({ interrupted: false }));
        const s = runtime.controller.threads?.get?.(tid);
        const report = runtime.controller.report(tid, turnId);
        if (report?.status === 'inProgress' || s?.status === 'inProgress') {
          if (res?.interrupted === false && s?.status === 'inProgress') {
            state.phase = 'uncertain';
          } else {
            state.phase = 'uncertain';
          }
        } else {
          state.phase = 'aborted';
        }
      } else if (state.phase === 'running') {
        state.phase = 'aborted';
      } else if (state.phase === 'uncertain') {
        // Re-check whether the server still reports an inProgress turn.
        if (runtime && tid) {
          const s = runtime.controller.threads?.get?.(tid);
          if (s?.status === 'inProgress') state.phase = 'uncertain';
          else state.phase = 'aborted';
        }
      }
      state.activeTurnId = null;
      state.turnAbortCtrl = null;
      if (state.phase === 'aborted') {
        const out = {
          status: 'aborted',
          text: state.finalText || 'Codex turn was interrupted.',
          threadId: state.threadId || undefined,
          turnId: state.lastTurnId || undefined,
        };
        state.lastResult = out;
      }
      await this.persistDurable(state).catch(() => {});
    }).catch(() => {});

    // The immediate interrupt has been issued and cancelledInputIds records the
    // pre-stop instructions to suppress. Always clear abortRequested here so a
    // child stopped while uncertain (inflightOp) is NOT permanently stuck in
    // aborted state; subsequent step() checks signal.aborted for its own call
    // lifetime and consults cancelledInputIds to avoid re-igniting pre-stop work.
    state.abortRequested = false;
    return { interrupted: state.phase === 'aborted', status: state.phase };
  }

  drainBlockingQuestions(sessionId) {
    const state = this.sessions.get(String(sessionId));
    if (!state?.runtime || !state.threadId) return 0;
    const pending = state.runtime.controller.pendingFor(state.threadId);
    let count = 0;
    for (const item of pending) {
      try {
        state.runtime.controller.respond(item.request_id, {});
        count += 1;
      } catch {}
    }
    if (count > 0) state.autoAnsweredQuestions = (state.autoAnsweredQuestions || 0) + count;
    return count;
  }

  persistLight(state) {
    // Best-effort lightweight persistence (signature deduped, never blocks caller).
    this.store.persist(state, { lightweight: true }).catch(() => {});
  }

  async persistDurable(state, opts = {}) {
    await this.store.persist(state, { required: true, ...opts });
  }

  ensureDurableBound(state) {
    if (!state.threadId || state.durableBound) return;
    state.durableBound = true;
    this.persistDurable(state, { flush: true, forceSession: true }).catch((err) => {
      // Session record failed; stateDir snapshot already written synchronously.
      this.logger?.warn?.(`codex-native-relay: could not flush session record for ${state.sessionId}: ${String(err?.message || err)}`);
    });
  }

  /** Resume a persisted Codex thread and surface a hard error if rollout is missing. */
  async resumeBoundThread(state, runtime, cwd, signal) {
    if (!state.threadId) return;
    runtime.controller.config.sandbox = this.effectiveSandbox(state.sessionId);
    if (runtime.controller.isThreadLoaded?.(runtime.controller.threads.get(state.threadId))) return;
    await runtime.controller.ensureLoaded(state.threadId, { cwd }, signal);
  }

  /**
   * Reconcile any in-flight or uncertain turn. Returns when state.inflightOp is
   * cleared (either confirmed and adopted, or proven not delivered). Leaves
   * state.phase === 'uncertain' when still undecidable, without resending.
   */
  async reconcilePendingState(state, runtime, cwd, signal) {
    if (!state.threadId) {
      // A brand-new thread creation or first turn failed before a threadId was
      // persisted; if an op was recorded with threadId=null, re-check stateDir.
      state.inflightOp = undefined;
      return;
    }
    await this.resumeBoundThread(state, runtime, cwd, signal).catch(() => {});

    if (state.inflightOp) {
      const op = state.inflightOp;
      const res = await reconcileInflightOp(runtime, state.threadId, op, { cwd, signal });
      if (res.outcome === 'confirmed') {
        // Adopt confirmed operation.
        this.markIdsProcessed(state, op.messageIds || []);
        this.advanceProcessedCount(state, selectAgentInputs(this.lastMessagesFor(state)));
        state.inflightOp = undefined;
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
        state.inflightOp = undefined;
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
    } catch {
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
    const runtime = state.runtime;
    const text = pending.map((p) => p.text).join('\n\n');
    const ids = pending.map((p, i) => p.id || `anon-${i}-${state.processedCount}`);
    const latestTurns = await listRecentTurns(runtime, state.threadId, 1);
    const expectedPrevTurnId = latestTurns[0]?.id || state.lastTurnId || undefined;
    const clientId = batchIdOf(ids, 'start');

    // Persist submission intent BEFORE RPC (write-ahead).
    state.inflightOp = {
      kind: 'start',
      clientId,
      text,
      messageIds: ids,
      expectedPrevTurnId: expectedPrevTurnId || null,
      expectedTurnId: null,
      startedAt: Date.now(),
    };
    this.markIdsProcessed(state, ids);
    state.phase = 'running';
    await this.persistDurable(state, { flush: true }).catch((err) => {
      // If durable write fails we still have stateDir + session append fallback;
      // only abort if both session record and snapshot are unavailable.
      this.logger?.warn?.(`codex-native-relay: pre-submit persist warning: ${String(err?.message || err)}`);
    });

    state.turnAbortCtrl = new AbortController();
    const turnSignal = signal
      ? AbortSignal.any([signal, state.turnAbortCtrl.signal])
      : state.turnAbortCtrl.signal;

    let turnId;
    try {
      turnId = await runtime.controller.startTurnForThread(state.threadId, {
        prompt: text,
        cwd,
        signal: turnSignal,
        clientUserMessageId: clientId,
        timeoutMs: this.rpcTimeoutMs,
      }, { agent: exec?.agent });
    } catch (err) {
      const cls = classifyRpcFailure(err, turnSignal, 'start');
      if (cls === 'confirmed-start') {
        turnId = err.turnId;
        state.inflightOp = undefined;
        state.turnsOnThread = (state.turnsOnThread || 0) + 1;
        state.turnSeq += 1;
        state.activeTurnId = turnId;
        state.lastTurnId = turnId;
        state.phase = 'running';
        state.lastPrompt = text;
        this.store.persist(state).catch(() => {});
        return turnId;
      }
      if (cls === 'rejected') {
        // Proven not accepted by server.
        this.unmarkIds(state, ids);
        state.inflightOp = undefined;
        state.phase = 'idle';
        this.store.persist(state).catch(() => {});
        throw err;
      }
      // Ambiguous failure: reconcile immediately before deciding anything.
      const rec = await reconcileInflightOp(runtime, state.threadId, state.inflightOp, { cwd, signal: null });
      if (rec.outcome === 'confirmed') {
        turnId = rec.turnId;
        state.inflightOp = undefined;
        state.turnsOnThread = (state.turnsOnThread || 0) + 1;
        state.turnSeq += 1;
        state.activeTurnId = turnId;
        state.lastTurnId = turnId;
        state.phase = 'running';
        state.lastPrompt = text;
        this.store.persist(state).catch(() => {});
        return turnId;
      }
      if (rec.outcome === 'not_submitted') {
        this.unmarkIds(state, ids);
        state.inflightOp = undefined;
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

    // turn/start returned normally; clear write-ahead intent.
    state.inflightOp = undefined;
    state.cancelledInputIds = undefined;
    state.currentTurnStartedAt = Date.now();
    state.uncertainSince = 0;
    state.turnSeq += 1;
    state.turnsOnThread = (state.turnsOnThread || 0) + 1;
    state.activeTurnId = turnId;
    state.lastTurnId = turnId;
    state.phase = 'running';
    state.lastPrompt = text;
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
    const runtime = state.runtime;
    const text = pending.map((p) => p.text).join('\n\n');
    const ids = pending.map((p, i) => p.id || `anon-steer-${i}-${state.processedCount}`);
    const clientId = batchIdOf(ids, 'steer');

    state.inflightOp = {
      kind: 'steer',
      clientId,
      text,
      messageIds: ids,
      expectedTurnId: targetTurnId,
      startedAt: Date.now(),
    };
    this.markIdsProcessed(state, ids);
    // Persist pre-steer intent synchronously (snapshot) and session record (async flush).
    const snapPromise = this.persistDurable(state, { flush: true }).catch((err) => {
      this.logger?.warn?.(`codex-native-relay: pre-steer persist warning: ${String(err?.message || err)}`);
    });

    let steerErr = null;
    try {
      await runtime.controller.steer(state.threadId, text, signal, {
        expectedTurnId: targetTurnId,
        clientUserMessageId: clientId,
        timeoutMs: this.rpcTimeoutMs,
      });
    } catch (err) {
      steerErr = err;
    }
    await snapPromise.catch(() => {});

    if (!steerErr) {
      state.inflightOp = undefined;
      this.store.persist(state).catch(() => {});
      return { delivered: true };
    }

    const cls = classifyRpcFailure(steerErr, signal, 'steer');
    const conflict = isConflictOrNoActiveError(steerErr);

    if (cls === 'rejected') {
      state.inflightOp = undefined;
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
    if (rec.outcome === 'confirmed') {
      state.inflightOp = undefined;
      this.store.persist(state).catch(() => {});
      return { delivered: true };
    }
    if (rec.outcome === 'not_submitted') {
      this.unmarkIds(state, ids);
      state.inflightOp = undefined;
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
    if (this.disposed) throw new Error('codex-native-relay: broker is disposed');
    const id = String(sessionId || '');
    if (!id) throw new Error('codex_relay_step requires a child session id');
    this.verifyChild(id, exec);

    return this.withChildLock(id, async () => {
      if (this.disposed) throw new Error('codex-native-relay: broker is disposed');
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
      const effectiveMessages = messages || (typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []);
      state.lastEffectiveMessages = effectiveMessages;
      const cwd = this.confineCwd(state.header?.cwd);
      const signal = exec?.signal;
      const genAtEntry = state.generation || 0;
      const abortedAtEntry = Boolean(signal?.aborted || state.abortRequested);

      try {
        await this.hydrateState(state);
        const runtime = this.ensureRuntime(id);
        runtime.controller.config.sandbox = this.effectiveSandbox(id);

        if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, state.lastTurnId);

        // If child was previously stopped (phase 'aborted'), new un-cancelled input
        // can continue it on the same Codex thread; without new input keep it aborted.
        if (state.phase === 'aborted') {
          const pendingAfterStop = this.pendingInputs(state, effectiveMessages).pending;
          if (!pendingAfterStop.length && state.phase === 'aborted' && !state.inflightOp) {
            return {
              status: 'aborted',
              text: state.finalText || 'Codex turn was interrupted.',
              threadId: state.threadId || undefined,
              turnId: state.lastTurnId || undefined,
            };
          }
          state.phase = 'idle';
        }

        // Reconcile uncertain phase or write-ahead inflight intent first.
        if (state.phase === 'uncertain' || state.inflightOp) {
          if (!state.uncertainSince) state.uncertainSince = Date.now();
          await this.reconcilePendingState(state, runtime, cwd, null);
          if (state.phase === 'uncertain') {
            if (Date.now() - state.uncertainSince > this.uncertainBudgetMs) {
              const msg = 'Codex submission could not be confirmed within the reconciliation budget. No duplicate request was sent; send a new instruction to continue on the same thread or inspect Codex.';
              state.phase = 'failed';
              state.inflightOp = undefined;
              state.lastResult = { status: 'failed', text: msg };
              this.store.persist(state).catch(() => {});
              return { status: 'failed', text: msg, threadId: state.threadId || undefined, turnId: state.lastTurnId || undefined };
            }
            return this.uncertainResult(state);
          }
          state.uncertainSince = 0;
          if (state.phase === 'running' && state.activeTurnId) {
            await this.waitSlice(state, state.activeTurnId, signal);
            if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, state.activeTurnId);
            const report = runtime.controller.report(state.threadId, state.activeTurnId);
            const unsubmitted = this.pendingInputs(state, effectiveMessages).pending;
            if (report.status !== 'inProgress' && unsubmitted.length === 0) {
              return this.finishStepSnapshot(state, report, signal);
            }
            if (report.status === 'inProgress' && unsubmitted.length === 0) {
              return this.finishStepSnapshot(state, report, signal);
            }
            if (report.status !== 'inProgress') {
              state.activeTurnId = null;
              state.phase = report.status === 'completed' ? 'completed' : 'idle';
              state.finalText = state.finalText || cleanFinalText(report);
            }
          }
        }

        if (state.threadId) {
          await this.resumeBoundThread(state, runtime, cwd, null);
        }

        // Unified bounded action loop for one relay step:
        // Each iteration either waits on an active turn, steers pending input into
        // an active turn (falling back to a fresh turn when the turn completed),
        // or starts a fresh turn on the bound thread. At most two turn-start
        // attempts per tool call so a single call cannot spawn unbounded turns.
        let startAttempts = 0;
        let steerRounds = 0;
        for (let iter = 0; iter < 12; iter += 1) {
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
            return {
              status: 'yield-turn',
              text: 'Yielding turn to deliver your queued message to the running Codex worker.',
              threadId: state.threadId || undefined,
            };
          }

          let activeTurnId = await this.findActiveTurnId(state, runtime, cwd);

          if (!activeTurnId) {
            state.activeTurnId = null;
            if (state.phase === 'running') state.phase = 'idle';
            const pendingNow = this.pendingInputs(state, effectiveMessages).pending;
            if (!pendingNow.length) {
              // Nothing new from the lead: if we are already idle after an active
              // turn this call steered/waited on, report that turn's settled outcome.
              if (iter > 0 && state.lastTurnId) {
                const report = runtime.controller.report(state.threadId, state.lastTurnId);
                if (report && report.status && report.status !== 'inProgress') {
                  return this.finishStepSnapshot(state, report, signal);
                }
              }
              return this.idleSnapshot(state, cwd);
            }
            if (startAttempts >= 2) {
              // Started turns twice already in this single tool call and still have
              // unsubmitted lead input: return running if a turn is active, else
              // return last known result so DSH loop admits inbox without spinning.
              const report = state.lastTurnId ? runtime.controller.report(state.threadId, state.lastTurnId) : null;
              if (report && report.status === 'inProgress') return this.finishStepSnapshot(state, report, signal);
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
              state.threadId = await runtime.controller.startThread({ cwd }, { agent: exec?.agent });
              state.turnsOnThread = 0;
              this.ensureDurableBound(state);
            }
            startAttempts += 1;
            const turnId = await this.submitNewTurn(state, pendingNow, cwd, signal, exec);
            if (state.phase === 'uncertain') return this.uncertainResult(state);
            if (!turnId) {
              if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, state.lastTurnId);
              return this.uncertainResult(state);
            }
            state.lastTurnId = turnId;
            await this.waitSlice(state, turnId, signal);
            if (signal?.aborted || state.abortRequested) return this.finishAbortedStep(state, turnId);
            const report = runtime.controller.report(state.threadId, turnId);
            if (report.status === 'inProgress' || report.status === 'waitingForInput') {
              return this.finishStepSnapshot(state, report, signal);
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
            if (!unsubmitted.length || startAttempts >= 2) {
              if (!unsubmitted.length) return this.finishStepSnapshot(state, report, signal);
              state.activeTurnId = null;
              state.phase = report.status === 'completed' ? 'completed' : state.phase;
              state.finalText = cleanFinalText(report);
              continue;
            }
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
              return this.finishStepSnapshot(state, runtime.controller.report(state.threadId, activeTurnId), signal);
            }
            steerRounds += 1;
            const sr = await this.submitSteer(state, pendingNow, activeTurnId, signal);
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
          if (signal?.aborted || state.abortRequested) {
            return this.finishAbortedStep(state, activeTurnId);
          }
          const report = runtime.controller.report(state.threadId, activeTurnId);
          if (report.status === 'inProgress' || report.status === 'waitingForInput') {
            return this.finishStepSnapshot(state, report, signal);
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
          return this.finishStepSnapshot(state, report, signal);
        }

        const fallbackReport = state.lastTurnId ? runtime.controller.report(state.threadId, state.lastTurnId) : null;
        if (fallbackReport) return this.finishStepSnapshot(state, fallbackReport, signal);
        return this.idleSnapshot(state, cwd);
      } catch (err) {
        // Only treat errors as cancellation when the signal was actually aborted
        // or an abort was explicitly requested on this generation. A stale
        // state.phase==='aborted' from a PREVIOUS turn must never mask a genuine
        // submission error for new post-stop instructions.
        if (signal?.aborted || state.abortRequested || (err?.name === 'AbortError' && state.phase === 'aborted')) {
          return this.finishAbortedStep(state, state.lastTurnId);
        }
        if (state.phase !== 'uncertain') {
          state.phase = 'failed';
          state.lastResult = { status: 'failed', error: String(err?.message || err) };
          this.store.persist(state).catch(() => {});
        }
        throw err;
      }
    });
  }

  async findActiveTurnId(state, runtime, cwd) {
    if (!state.threadId) return null;
    await runtime.controller.ensureLoaded(state.threadId, { cwd }, null);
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
    const text = state.phase === 'aborted' && !state.finalText
      ? 'Codex turn was interrupted.'
      : (state.finalText || cleanFinalText(state.lastResult || {}));
    const status = state.phase === 'failed'
      ? 'failed'
      : (state.phase === 'aborted' && !state.finalText ? 'aborted' : 'completed');
    const out = {
      status,
      text,
      threadId: state.threadId || undefined,
      turnId: state.lastTurnId || undefined,
      cwd,
      sandbox: this.effectiveSandbox(state.sessionId),
    };
    state.lastResult = out;
    this.persistLight(state);
    return out;
  }

  finishAbortedStep(state, turnId) {
    // Remember currently-processed ids as cancelled on abort-triggered paths so
    // they are never treated as fresh work on subsequent polls.
    if (!state.cancelledInputIds) state.cancelledInputIds = new Set();
    for (const id of state.processedIds) state.cancelledInputIds.add(id);
    try {
      const controller = state.runtime?.controller;
      const tid = state.threadId;
      const targetTurn = turnId || state.activeTurnId || state.lastTurnId;
      const promises = [];
      if (controller && tid) {
        if (targetTurn) {
          const p1 = controller.fireInterruptImmediate(tid, targetTurn);
          if (p1 && typeof p1.catch === 'function') promises.push(p1.catch(() => {}));
          const p2 = controller.interruptExpectedTurn(tid, targetTurn, null);
          if (p2 && typeof p2.catch === 'function') promises.push(p2.catch(() => {}));
        }
        // Always follow with interruptNow: it queries the server for the current
        // active turn id when local bookkeeping missed a turn that started right
        // before cancellation (prevents orphaned turns on lost turn/start reply).
        if (typeof controller.interruptNow === 'function') {
          const p3 = controller.interruptNow(tid, null);
          if (p3 && typeof p3.catch === 'function') promises.push(p3.catch(() => {}));
        }
      }
      state.pendingInterruptPromise = Promise.all(promises).catch(() => {});
    } catch {
      state.pendingInterruptPromise = Promise.resolve();
    }
    state.phase = 'aborted';
    state.activeTurnId = null;
    state.abortRequested = false;
    const out = {
      status: 'aborted',
      text: state.finalText || 'Codex turn was interrupted.',
      threadId: state.threadId || undefined,
      turnId: turnId || state.lastTurnId || undefined,
    };
    state.lastResult = out;
    this.store.persist(state).catch(() => {});
    return out;
  }

  uncertainResult(state) {
    const out = {
      status: 'uncertain',
      text: 'Previous Codex submission could not be confirmed and was not retried blindly; retry the relay step to re-check server state.',
      threadId: state.threadId || undefined,
      turnId: state.lastTurnId || undefined,
    };
    state.lastResult = out;
    return out;
  }

  finishStepSnapshot(state, report, signal) {
    this.drainBlockingQuestions(state.sessionId);
    if (signal?.aborted || state.phase === 'aborted') {
      return this.finishAbortedStep(state, report?.turn_id || state.lastTurnId);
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
      this.persistLight(state);
      return out;
    }
    state.activeTurnId = null;
    state.abortRequested = false;
    // Keep cancelledInputIds until new un-cancelled work is submitted; pendingInputs
    // already ignores cancelled ids. Reset only when a new turn actually starts.
    if (report.status === 'completed') state.phase = 'completed';
    else if (report.status === 'interrupted') state.phase = 'aborted';
    else state.phase = 'failed';
    state.finalText = cleanFinalText(report);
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
    this.store.persist(state).catch(() => {});
    return out;
  }

  recordFinal(sessionId, text) {
    const state = this.ensureSession(sessionId);
    state.finalText = text;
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
      processedCount: state.processedCount,
      inflightOp: state.inflightOp,
      finalText: state.finalText || undefined,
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
    }
    if (state.runtime) {
      try { state.runtime.dispose(); } catch {}
      state.runtime = null;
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
      state.generation = (state.generation || 0) + 1;
      try { state.turnAbortCtrl?.abort(new Error('broker disposed')); } catch {}
      this.wakeAll(state);
      if (state.runtime) {
        const tid = state.threadId;
        const turnId = state.activeTurnId || state.lastTurnId;
        if (tid && turnId && (state.phase === 'running' || state.inflightOp)) {
          try { state.runtime.controller.fireInterruptImmediate(tid, turnId); } catch {}
        }
        try { state.runtime.dispose(); } catch {}
        state.runtime = null;
      }
    }
    this.locks.clear();
  }
}

function stateIndexToken(p, i) {
  return `${i}:${String(p.text || '').slice(0, 32)}`;
}

function steerStateShouldYield(state, signal) {
  return Boolean(signal?.aborted || state.abortRequested);
}

module.exports = { RelayBroker, isTerminalWorkerStatus };
