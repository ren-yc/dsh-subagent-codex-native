'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PRESET_ID } = require('./constants.cjs');
const { assertDelegatedChild } = require('./identity.cjs');
const { selectAgentInputs } = require('./input.cjs');
const { createWorkerRuntime } = require('./worker-runtime.cjs');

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
 * binding. State is partitioned by child session id and never stored on the
 * shared preset plugin instance.
 */
class RelayBroker {
  constructor({ config, baseConfig, deps, logger, ctx, shareAux }) {
    this.config = config;
    this.baseConfig = baseConfig || config;
    this.deps = deps;
    this.logger = logger;
    this.ctx = ctx;
    this.shareAux = shareAux;
    this.stateDir = config.relay?.stateDir;
    this.waitSliceMs = config.relay?.waitSliceMs ?? 2000;
    this.presetId = config.relay?.preset || PRESET_ID;
    this.sessions = new Map();
    this.locks = new Map();
    this.preset = { id: this.presetId, registered: false, error: undefined };
    this.disposed = false;
    this.offEvents = [];

    if (this.stateDir) {
      fs.mkdirSync(this.stateDir, { recursive: true });
      this.restorePersisted();
    }
    this.attachSessionListeners();
  }

  attachSessionListeners() {
    if (typeof this.ctx?.on !== 'function') return;
    const onEvent = (session, event) => {
      const id = session?.id === undefined ? undefined : String(session.id);
      if (!id) return;
      const state = this.sessions.get(id);
      if (!state) return;
      if (event?.type === 'turn/end' && event?.data?.reason?.kind === 'aborted' && state.phase === 'running') {
        void this.abortChild(id, 'DSH turn aborted');
      }
      if (event?.type === 'turn/end' && state.wakeWaiters.size) {
        this.wakeAll(state);
      }
    };
    const offSessionEvent = this.ctx.on('session/event', onEvent);
    const offDisposed = this.ctx.on('session/disposed', (session) => {
      const id = session?.id === undefined ? undefined : String(session.id);
      if (id && this.sessions.has(id)) void this.releaseChild(id);
    });
    this.offEvents.push(offSessionEvent, offDisposed);
  }

  restorePersisted() {
    try {
      const files = fs.readdirSync(this.stateDir).filter((f) => f.endsWith('.json') && f !== 'relay-report.json');
      for (const file of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(this.stateDir, file), 'utf8'));
          if (!parsed || typeof parsed.sessionId !== 'string' || typeof parsed.threadId !== 'string') continue;
          const state = this.newSessionState(parsed.sessionId);
          state.header = parsed.header;
          state.threadId = parsed.threadId;
          state.lastTurnId = parsed.lastTurnId || null;
          state.phase = 'idle';
          state.processedIds = new Set(Array.isArray(parsed.processedIds) ? parsed.processedIds : []);
          state.processedCount = Number.isInteger(parsed.processedCount) ? parsed.processedCount : 0;
          state.turnsOnThread = Number.isInteger(parsed.turnsOnThread) ? parsed.turnsOnThread : 0;
          state.turnSeq = Number.isInteger(parsed.turnSeq) ? parsed.turnSeq : 0;
          state.finalText = typeof parsed.finalText === 'string' ? parsed.finalText : null;
          state.lastResult = parsed.result || null;
          state.restored = true;
          this.sessions.set(state.sessionId, state);
        } catch (err) {
          this.logger?.warn?.(`codex-native-relay: ignoring unreadable state file ${file}: ${String(err?.message || err)}`);
        }
      }
    } catch (err) {
      this.logger?.warn?.(`codex-native-relay: cannot read stateDir ${this.stateDir}: ${String(err?.message || err)}`);
    }
  }

  notePreset(result) {
    this.preset = { ...this.preset, ...result };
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
      schemaVersion: 1,
      relayAbiVersion: 1,
      sessionId: String(sessionId),
      phase: 'idle',
      adapterCalls: 0,
      toolCalls: 0,
      callSeq: 0,
      toolNames: [],
      header: this.sessionHeader(sessionId),
      threadId: null,
      activeTurnId: null,
      lastTurnId: null,
      turnSeq: 0,
      processedIds: new Set(),
      processedCount: 0,
      lastPrompt: '',
      finalText: null,
      lastResult: null,
      turnAbortCtrl: null,
      runtime: null,
      wakeWaiters: new Set(),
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
    this.persist(state);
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

  /** Serialize relay steps for one child so turns and steers never race. */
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
      onEvent: () => {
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

  /** Compute instruction messages not yet submitted to Codex for this child. */
  pendingInputs(state, messages) {
    const inputs = selectAgentInputs(messages);
    const pending = [];
    for (let i = 0; i < inputs.length; i += 1) {
      const item = inputs[i];
      if (item.id) {
        if (!state.processedIds.has(item.id)) pending.push(item);
      } else if (i >= state.processedCount) {
        pending.push(item);
      }
    }
    return { all: inputs, pending };
  }

  markProcessed(state, allInputs, submitted) {
    for (const item of submitted) {
      if (item.id) state.processedIds.add(item.id);
    }
    if (allInputs.length > state.processedCount) state.processedCount = allInputs.length;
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
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.wakeWaiters.delete(onWake);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onWake = () => {
        // Give the loop one tick to persist new inbox input before adapter reads it.
        setTimeout(finish, 50).unref?.();
      };
      const onAbort = () => {
        void this.abortChild(state.sessionId, 'relay tool signal aborted');
        finish();
      };
      // Listen on the session inbox by polling at 100ms so newly spliced
      // lead messages wake the slice without waiting the full timeout.
      const inboxTimer = setInterval(() => {
        try {
          const session = this.sessionOf(state.sessionId);
          const pendingNextStep = session ? (this.inboxMessageCount(session) ?? -1) : -1;
          if (pendingNextStep > (state.lastInboxCount || 0)) {
            state.lastInboxCount = pendingNextStep;
            onWake();
          }
        } catch {}
      }, 100);
      inboxTimer.unref?.();
      const finishWithCleanup = () => { clearInterval(inboxTimer); finish(); };
      const timer = setTimeout(finishWithCleanup, Math.max(1, this.waitSliceMs));
      timer.unref?.();
      state.wakeWaiters.add(onWake);
      if (signal?.aborted) { clearInterval(inboxTimer); onAbort(); return; }
      signal?.addEventListener('abort', () => { clearInterval(inboxTimer); onAbort(); }, { once: true });
      controller.waitForTurn(state.threadId, turnId, sliceSeconds, signal).then(() => { clearInterval(inboxTimer); finish(); }, () => { clearInterval(inboxTimer); finish(); });
    });
  }

  inboxMessageCount(session) {
    try {
      const events = typeof session.ownEvents === 'function' ? session.ownEvents() : [];
      let count = 0;
      for (const ev of events) {
        if (ev.type !== 'agent/inbox/spliced' || ev.data?.target !== 'next-step') continue;
        const start = ev.data.start || 0;
        const removed = ev.data.removedCount || 0;
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted.length : 0;
        count = Math.max(0, count - removed) + inserted;
      }
      return count;
    } catch {
      return -1;
    }
  }

  async abortChild(sessionId, reason) {
    const state = this.sessions.get(String(sessionId));
    if (!state) return { interrupted: false, status: 'unknown' };
    state.generation = (state.generation || 0) + 1;
    try { state.turnAbortCtrl?.abort(new Error(reason || 'relay aborted')); } catch {}
    this.wakeAll(state);
    const tid = state.threadId;
    if (!tid || !state.runtime) {
      if (state.phase === 'running') state.phase = 'aborted';
      state.activeTurnId = null;
      this.persist(state);
      return { interrupted: false, status: state.phase };
    }
    try {
      await state.runtime.controller.interruptExpectedTurn(tid, state.activeTurnId || state.lastTurnId, null).catch(() => {});
    } catch {}
    if (state.phase === 'running') {
      const s = state.runtime.controller.threads.get(tid);
      if (s && s.status === 'inProgress') {
        state.phase = 'uncertain';
        this.persist(state);
        return { interrupted: false, status: 'uncertain' };
      }
    }
    if (state.phase === 'running') state.phase = 'aborted';
    state.activeTurnId = null;
    state.updatedAt = new Date().toISOString();
    this.persist(state);
    return { interrupted: true, status: state.phase };
  }

  /** Respond to any blocking user-input requests so Codex never parks forever. */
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
    if (count > 0) {
      state.autoAnsweredQuestions = (state.autoAnsweredQuestions || 0) + count;
    }
    return count;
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
      const cwd = this.confineCwd(state.header?.cwd);
      const sandbox = this.effectiveSandbox(id);
      const signal = exec?.signal;

      try {
        const runtime = this.ensureRuntime(id);
        runtime.controller.config.sandbox = sandbox;
        const { all, pending } = this.pendingInputs(state, effectiveMessages);

        // If a turn is active on this child, steer new lead messages or poll progress.
        if (state.phase === 'running' && state.threadId && (state.activeTurnId || state.lastTurnId)) {
          const turnId = state.activeTurnId || state.lastTurnId;
          if (pending.length) {
            const text = pending.map((p) => p.text).join('\n\n');
            // Persist processing intent before RPC so lost acknowledgements
            // never cause blind re-steering of the same DSH message ids.
            const snapshotIds = pending.map((p) => p.id).filter(Boolean);
            this.markProcessed(state, all, pending);
            this.persist(state);
            try {
              await runtime.controller.steer(state.threadId, text, signal);
            } catch (err) {
              // Turn may have finished between status check and steer; fall through to report check.
              const latest = runtime.controller.report(state.threadId, turnId);
              if (latest.status === 'inProgress') {
                // Restore pending intent on confirmed non-delivery so next slice retries.
                for (const mid of snapshotIds) state.processedIds.delete(mid);
                throw err;
              }
            }
          }
          await this.waitSlice(state, turnId, signal);
          const report = runtime.controller.report(state.threadId, turnId);
          return this.finishStepSnapshot(state, report, all, [], signal);
        }

        // Idle/completed child: start a new turn on the bound Codex thread when new input exists.
        if (!pending.length) {
          const text = state.finalText || cleanFinalText(state.lastResult || {});
          state.updatedAt = new Date().toISOString();
          const idleResult = {
            status: state.phase === 'failed' ? 'failed' : state.phase === 'aborted' ? 'aborted' : 'completed',
            text,
            threadId: state.threadId || undefined,
            turnId: state.lastTurnId || undefined,
            cwd,
            sandbox,
          };
          state.lastResult = idleResult;
          this.persist(state);
          return idleResult;
        }

        state.header.cwd = cwd;
        if (!state.threadId) {
          const tid = await runtime.controller.startThread({ cwd }, { agent: exec?.agent });
          state.threadId = tid;
          state.turnsOnThread = 0;
          state.createdThread = true;
        }
        // For a thread restored from a previous process or app-server restart,
        // ensureLoaded performs thread/resume and reconciles stale turns.
        if (state.threadId && !runtime.controller.isThreadLoaded?.(runtime.controller.threads.get(state.threadId))) {
          await runtime.controller.ensureLoaded(state.threadId, { cwd }, signal);
          // Never silently start a second turn while a live turn is still running on a resumed thread.
          const existing = runtime.controller.report(state.threadId);
          if (existing.status === 'inProgress' && existing.turn_id) {
            state.activeTurnId = existing.turn_id;
            state.lastTurnId = existing.turn_id;
            state.phase = 'running';
            this.markProcessed(state, all, pending);
            await this.waitSlice(state, state.activeTurnId, signal);
            const report = runtime.controller.report(state.threadId, state.activeTurnId);
            return this.finishStepSnapshot(state, report, all, [], signal);
          }
        }
        const prompt = pending.map((p) => p.text).join('\n\n');
        state.turnAbortCtrl = new AbortController();
        const turnSignal = signal
          ? AbortSignal.any([signal, state.turnAbortCtrl.signal])
          : state.turnAbortCtrl.signal;
        const snapshotIds = pending.map((p) => p.id).filter(Boolean);
        this.markProcessed(state, all, pending);
        this.persist(state);
        let turnId;
        try {
          turnId = await runtime.controller.startTurnForThread(state.threadId, {
            prompt,
            cwd,
            signal: turnSignal,
          }, { agent: exec?.agent });
        } catch (err) {
          for (const mid of snapshotIds) state.processedIds.delete(mid);
          throw err;
        }
        state.turnSeq += 1;
        state.turnsOnThread = (state.turnsOnThread || 0) + 1;
        state.activeTurnId = turnId;
        state.lastTurnId = turnId;
        state.phase = 'running';
        state.lastPrompt = prompt;
        this.markProcessed(state, all, pending);
        this.persist(state);

        await this.waitSlice(state, turnId, signal);
        const report = runtime.controller.report(state.threadId, turnId);
        return this.finishStepSnapshot(state, report, all, [], signal);
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || state.phase === 'aborted') {
          await this.abortChild(id, 'relay step aborted').catch(() => {});
          const out = { status: 'aborted', text: state.finalText || 'Codex turn was interrupted.', threadId: state.threadId || undefined, turnId: state.lastTurnId || undefined };
          state.lastResult = out;
          state.phase = 'aborted';
          this.persist(state);
          return out;
        }
        state.phase = 'failed';
        state.lastResult = { status: 'failed', error: String(err?.message || err) };
        state.updatedAt = new Date().toISOString();
        this.persist(state);
        throw err;
      }
    });
  }

  finishStepSnapshot(state, report, all, pending, signal) {
    this.drainBlockingQuestions(state.sessionId);
    if (signal?.aborted || state.phase === 'aborted') {
      void this.abortChild(state.sessionId, 'relay cancelled').catch(() => {});
      const out = {
        status: 'aborted',
        text: report?.latest_message || state.finalText || 'Codex turn was interrupted.',
        threadId: state.threadId || undefined,
        turnId: state.lastTurnId || undefined,
      };
      state.phase = 'aborted';
      state.activeTurnId = null;
      state.lastResult = out;
      this.persist(state);
      return out;
    }
    if (report.status === 'inProgress') {
      state.phase = 'running';
      state.updatedAt = new Date().toISOString();
      const out = {
        status: 'running',
        threadId: state.threadId,
        turnId: report.turn_id || state.lastTurnId || undefined,
        progress: report.latest_message || '',
        turnsOnThread: state.turnsOnThread || 1,
      };
      state.lastResult = out;
      this.persist(state);
      return out;
    }
    state.activeTurnId = null;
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
    this.persist(state);
    return out;
  }

  recordFinal(sessionId, text) {
    const state = this.ensureSession(sessionId);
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
      sessions: [...this.sessions.values()].map((state) => this.serializableState(state)),
      updatedAt: new Date().toISOString(),
    };
  }

  serializableState(state) {
    return {
      schemaVersion: state.schemaVersion,
      relayAbiVersion: state.relayAbiVersion,
      sessionId: state.sessionId,
      phase: state.phase,
      adapterCalls: state.adapterCalls,
      toolCalls: state.toolCalls,
      toolNames: state.toolNames,
      header: state.header,
      threadId: state.threadId || undefined,
      activeTurnId: state.activeTurnId || undefined,
      lastTurnId: state.lastTurnId || undefined,
      turnSeq: state.turnSeq,
      turnsOnThread: state.turnsOnThread || 0,
      processedIds: [...state.processedIds].slice(-2000),
      processedCount: state.processedCount,
      finalText: state.finalText || undefined,
      result: state.lastResult || undefined,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  }

  persist(state) {
    if (!this.stateDir) return;
    try {
      const safe = String(state.sessionId).replace(/[^A-Za-z0-9._-]/g, '_');
      const file = path.join(this.stateDir, `${safe}.json`);
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.serializableState(state), null, 2) + '\n', 'utf8');
      fs.renameSync(temp, file);
      const reportFile = path.join(this.stateDir, 'relay-report.json');
      const reportTemp = `${reportFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(reportTemp, JSON.stringify(this.report(), null, 2) + '\n', 'utf8');
      fs.renameSync(reportTemp, reportFile);
    } catch (err) {
      this.logger?.warn?.(`codex-native-relay: cannot persist broker state: ${String(err?.message || err)}`);
    }
  }

  async releaseChild(sessionId) {
    const id = String(sessionId);
    const state = this.sessions.get(id);
    if (!state) return;
    await this.abortChild(id, 'child session released').catch(() => {});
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
      try { state.turnAbortCtrl?.abort(new Error('broker disposed')); } catch {}
      this.wakeAll(state);
      if (state.runtime) {
        const tid = state.threadId;
        const turnId = state.activeTurnId || state.lastTurnId;
        if (tid && turnId && state.phase === 'running') {
          // Fire-and-forget immediate interrupt before disposing the client.
          try { state.runtime.controller.fireInterruptImmediate(tid, turnId); } catch {}
        }
        try { state.runtime.dispose(); } catch {}
        state.runtime = null;
      }
    }
    this.locks.clear();
  }
}

module.exports = { RelayBroker, isTerminalWorkerStatus };
