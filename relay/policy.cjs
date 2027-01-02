'use strict';

const path = require('node:path');

// Cordis exposes the original service target through this public symbol;
// ctx.get() may return a fresh traceable Proxy for the same target.
const serviceTarget = (service) => service?.[Symbol.for('cordis.original')] ?? service;

function within(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function policyChanged(message = 'The relay child policy changed before the request was sent.') {
  const err = new Error(`codex-native-relay: ${message}`);
  err.name = 'RelayPolicyChangedError';
  err.rpcNotSent = true;
  return err;
}

/** Resolve local execution boundaries only from the live child's service domain. */
class RelayPolicy {
  constructor(broker) { this.broker = broker; }

  read(state) {
    const broker = this.broker;
    broker.assertLive();
    const live = broker.resolveSessionContext(state.sessionId);
    const session = live?.session;
    if (!live || !session || String(session.header?.id ?? session.id) !== state.sessionId) {
      throw policyChanged('The live child Agent and Session service domain is unavailable.');
    }
    const ctx = live?.ctx;
    let service, directory, resolved;
    try {
      service = ctx?.get?.('sandboxPolicy');
      directory = ctx?.get?.('workingDirectory');
      if (state.policySession === session && state.reliedOnPolicy && !service) {
        throw new Error('the previously active sandboxPolicy service is unavailable');
      }
      if (service) {
        if (typeof service.resolve !== 'function') throw new Error('sandboxPolicy.resolve is unavailable');
        resolved = service.resolve({ session });
        if (!resolved || !['read-only', 'workspace-write', 'danger-full-access'].includes(resolved.mode)) {
          throw new Error('sandboxPolicy.resolve returned an invalid policy');
        }
        state.reliedOnPolicy = true;
      }
      if (state.policySession !== session) {
        state.reliedOnPolicy = Boolean(service);
        state.policySession = session;
      }
      // The remote host selector has its own cwd. get(session) is the local
      // directory; host(session).cwd must never be resolved on this machine.
      const selected = directory?.host?.(session);
      if (selected && typeof directory.get !== 'function') throw new Error('the selected host has no local working directory');
      const requested = directory ? directory.get(session) : (resolved?.workspaceRoot || session.header?.cwd);
      const cwd = broker.confineCwd(requested);
      const root = resolved?.workspaceRoot ? broker.confineCwd(resolved.workspaceRoot) : cwd;
      if (!within(cwd, root)) throw new Error('the local cwd is outside the current sandbox workspace root');
      const mode = broker.baseConfig.sandbox === 'read-only' || resolved?.mode === 'read-only' ? 'read-only' : 'workspace-write';
      const writableRoots = Object.freeze(mode === 'read-only' ? [] : [cwd]);
      const key = JSON.stringify([cwd, root, mode]);
      const snapshot = Object.freeze({ session, agent: live?.agent, ctx, cwd, root, mode, writableRoots,
        policyIdentity: serviceTarget(service), directoryIdentity: serviceTarget(directory), key });
      const previous = state.livePolicy;
      if (previous && (previous.key !== key || previous.session !== session || previous.ctx !== ctx || previous.agent !== snapshot.agent
        || previous.policyIdentity !== snapshot.policyIdentity || previous.directoryIdentity !== snapshot.directoryIdentity)) {
        this.invalidate(state, snapshot);
      }
      state.livePolicy = snapshot;
      state.policyError = undefined;
      return snapshot;
    } catch (err) {
      this.invalidate(state);
      state.policyError = String(err?.message || err);
      throw policyChanged(`Current child policy could not be resolved: ${state.policyError}`);
    }
  }

  invalidate(state, next) {
    state.policyEpoch = (state.policyEpoch || 0) + 1;
    state.authority = undefined;
    state.runtime?.controller?.revokeRelayApprovals?.('relay child policy changed');
    const admitted = state.turnPolicy;
    const needsStop = admitted && (!next || next.cwd !== admitted.cwd
      || (admitted.mode !== 'read-only' && next.mode === 'read-only'));
    if (needsStop && (state.activeTurnId || state.inflightOp || state.phase === 'running')) {
      state.policyStopPending = true;
      state.interruptPending = true;
      try { state.runtime?.controller?.fireInterruptImmediate(state.threadId, state.activeTurnId || state.lastTurnId); } catch {}
      this.broker.wakeAll(state);
    }
  }

  guard(state, snapshot, generation, signal, allowPolicyStop = false) {
    this.broker.assertGeneration(state, generation, signal);
    const current = this.read(state);
    if (current.key !== snapshot.key || current.session !== snapshot.session || current.ctx !== snapshot.ctx || current.agent !== snapshot.agent
      || current.policyIdentity !== snapshot.policyIdentity || current.directoryIdentity !== snapshot.directoryIdentity) {
      throw policyChanged();
    }
    if (state.policyStopPending && !allowPolicyStop) throw policyChanged('The previous policy turn must be confirmed stopped first.');
    return current;
  }

  threadSendGuard(state, snapshot, generation, signal, allowPolicyStop = false) {
    return (method, params) => {
      this.guard(state, snapshot, generation, signal, allowPolicyStop);
      if (method === 'thread/start' || method === 'thread/resume') {
        if (params?.cwd !== snapshot.cwd || params?.sandbox !== snapshot.mode) {
          throw policyChanged('The thread request differs from the current child policy.');
        }
      }
    };
  }

  approval(state, threadId, turnId) {
    this.broker.assertLive();
    const current = this.read(state);
    const admitted = state.turnPolicy;
    const runtime = state.runtime;
    const local = runtime?.controller.threads.get(threadId);
    // A started notification can precede the start RPC response. Accept only
    // the controller's live turn for our already-sent start intent.
    const earlyTurn = state.inflightOp?.kind === 'start' && state.startAdmission === state.inflightOp
      && turnId && turnId !== state.inflightOp.expectedPrevTurnId
      && local?.status === 'inProgress' && local.activeTurnId === turnId && local.turnId === turnId;
    if (!admitted || state.threadId !== threadId || state.abortRequested || state.policyStopPending
      || !turnId || (!earlyTurn && turnId !== (state.activeTurnId || state.lastTurnId))
      || !runtime?.controller.isThreadLoaded(local) || local?.status !== 'inProgress'
      || local.activeTurnId !== turnId || local.turnId !== turnId
      || runtime.controller.lifetimeCtrl.signal.aborted
      || admitted.cwd !== current.cwd) throw policyChanged();
    const epoch = state.policyEpoch, generation = state.generation;
    const processGeneration = runtime.client.generation;
    const check = () => {
      this.broker.assertLive();
      const live = this.read(state);
      if (state.policyEpoch !== epoch || state.generation !== generation || runtime !== state.runtime
        || runtime.client.generation !== processGeneration || state.abortRequested || state.policyStopPending
        || runtime.controller.lifetimeCtrl.signal.aborted
        || local.status !== 'inProgress' || local.activeTurnId !== turnId || local.turnId !== turnId
        || state.turnPolicy !== admitted || live.session !== current.session || live.key !== current.key) throw policyChanged();
      return true;
    };
    return { check, config: { ...runtime.controller.config,
      sandbox: current.mode === 'read-only' || admitted.mode === 'read-only' ? 'read-only' : 'workspace-write',
      workspaceRoots: [current.cwd] } };
  }
}

module.exports = { RelayPolicy, policyChanged, within };
