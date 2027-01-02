'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { TrustedStateDirectory, UnsafeStateDirectoryError } = require('./trusted-state-dir.cjs');
const { SessionDurabilityProof } = require('./session-durability.cjs');
const { validIdentity } = require('./process-identity.cjs');

const RECORD_TYPE = 'plugin:dsh-subagent-codex-native/relay-state';
const CANCELLATION_RECORD_TYPE = 'plugin:dsh-subagent-codex-native/relay-cancellation';
const REPORT_FILE = 'relay-report.json';

let cachedRecordApi = null;

function safeFileName(sessionId) {
  return `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

function installAnchorFrom(ctx) {
  try {
    const fromProfile = ctx?.get?.('profileContext')?.installAnchor;
    if (typeof fromProfile === 'string' && fromProfile) return fromProfile;
  } catch {}
  try {
    const resolution = ctx?.get?.('pluginPackages')?.resolution;
    if (typeof resolution?.installAnchor === 'string' && resolution.installAnchor) return resolution.installAnchor;
  } catch {}
  return undefined;
}

async function loadSessionRecordApi(ctx, logger) {
  if (cachedRecordApi) return cachedRecordApi;
  const anchor = installAnchorFrom(ctx);
  if (!anchor) return null;
  try {
    const requireFromDsh = createRequire(anchor);
    const resolved = requireFromDsh.resolve('@deepseek-ai/dsh-session-store');
    const mod = await import(pathToFileURL(resolved).href);
    if (typeof mod.appendPluginRecord !== 'function') return null;
    cachedRecordApi = { appendPluginRecord: mod.appendPluginRecord };
    return cachedRecordApi;
  } catch (err) {
    logger?.warn?.(`codex-native-relay: session plugin records unavailable, using stateDir snapshots only: ${String(err?.message || err)}`);
    return null;
  }
}

function stateRecordBody(state) {
  return {
    threadId: state.threadId || null,
    durableBound: Boolean(state.durableBound),
    turnsOnThread: state.turnsOnThread || 0,
    lastTurnId: state.lastTurnId || null,
    processedIds: [...state.processedIds],
    processedCount: state.processedCount || 0,
    cancelledInputIds: [...(state.cancelledInputIds || [])],
    interruptPending: Boolean(state.interruptPending),
    policyStopPending: Boolean(state.policyStopPending),
    inflightOp: state.inflightOp || null,
    phase: state.phase || 'idle',
    finalText: state.finalText || null,
    finalTurnId: state.finalTurnId || null,
  };
}

function recordSignature(state) {
  return JSON.stringify(stateRecordBody(state));
}

function cursorSignature(record) {
  return JSON.stringify({
    processedIds: [...(record.processedIds || [])].map(String).sort(),
    processedCount: Number(record.processedCount) || 0,
    cancelledInputIds: [...(record.cancelledInputIds || [])].map(String).sort(),
    interruptPending: Boolean(record.interruptPending),
    policyStopPending: Boolean(record.policyStopPending),
    inflightOp: record.inflightOp || null,
  });
}

function snapshotFromState(state) {
  return {
    schemaVersion: 2,
    relayAbiVersion: 1,
    revision: state.revision || 0,
    sessionId: state.sessionId,
    phase: state.phase,
    parentSession: state.header?.parentSession,
    threadId: state.threadId || undefined,
    durableBound: Boolean(state.durableBound),
    activeTurnId: state.activeTurnId || undefined,
    lastTurnId: state.lastTurnId || undefined,
    turnSeq: state.turnSeq || 0,
    turnsOnThread: state.turnsOnThread || 0,
    processedIds: [...state.processedIds],
    processedCount: state.processedCount || 0,
    cancelledInputIds: [...(state.cancelledInputIds || [])],
    interruptPending: Boolean(state.interruptPending),
    policyStopPending: Boolean(state.policyStopPending),
    inflightOp: state.inflightOp || undefined,
    finalText: state.finalText || undefined,
    finalTurnId: state.finalTurnId || undefined,
    result: state.lastResult || undefined,
    createdAt: state.createdAt,
    updatedAt: new Date().toISOString(),
  };
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || typeof snapshot.sessionId !== 'string' || !snapshot.sessionId) {
    throw new Error('snapshot must be an object with a non-empty string sessionId');
  }
  if (snapshot.schemaVersion !== 2 || snapshot.relayAbiVersion !== 1) {
    throw new Error('unsupported snapshot schemaVersion or relayAbiVersion');
  }
  const hasThread = typeof snapshot.threadId === 'string' && snapshot.threadId.length > 0;
  if (typeof snapshot.durableBound !== 'boolean' || snapshot.durableBound !== hasThread
    || (!hasThread && snapshot.threadId != null)) {
    throw new Error('snapshot threadId and durableBound must describe the same binding');
  }
  for (const field of ['processedIds', 'cancelledInputIds']) {
    if (!Array.isArray(snapshot[field]) || snapshot[field].some((id) => typeof id !== 'string' || !id)) {
      throw new Error(`snapshot ${field} must be an array of non-empty strings`);
    }
  }
  for (const field of ['revision', 'turnSeq', 'turnsOnThread', 'processedCount']) {
    if (!Number.isSafeInteger(snapshot[field]) || snapshot[field] < 0) {
      throw new Error(`snapshot ${field} must be a non-negative safe integer`);
    }
  }
  if (!hasThread && (snapshot.turnsOnThread > 0 || snapshot.activeTurnId != null
    || snapshot.lastTurnId != null || snapshot.finalTurnId != null || snapshot.inflightOp != null)) {
    throw new Error('snapshot turn state requires a thread binding');
  }
  for (const field of ['interruptPending', 'policyStopPending']) {
    if (typeof snapshot[field] !== 'boolean') throw new Error(`snapshot ${field} must be a boolean`);
  }
  if (!['idle', 'running', 'uncertain', 'completed', 'aborted', 'failed'].includes(snapshot.phase)) {
    throw new Error('snapshot phase is missing or invalid');
  }
  if (typeof snapshot.updatedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.updatedAt))) {
    throw new Error('snapshot updatedAt must be a timestamp');
  }
  for (const field of ['parentSession', 'activeTurnId', 'lastTurnId', 'finalText', 'finalTurnId', 'createdAt']) {
    if (snapshot[field] != null && typeof snapshot[field] !== 'string') throw new Error(`snapshot ${field} must be a string`);
  }
  if (snapshot.inflightOp != null && (typeof snapshot.inflightOp !== 'object' || Array.isArray(snapshot.inflightOp)
    || !['start', 'steer'].includes(snapshot.inflightOp.kind))) {
    throw new Error('snapshot inflightOp must be a start or steer operation');
  }
  if (snapshot.inflightOp != null) {
    const op = snapshot.inflightOp;
    if (typeof op.clientId !== 'string' || !op.clientId || typeof op.text !== 'string'
      || !Array.isArray(op.messageIds) || !op.messageIds.length
      || op.messageIds.some((id) => typeof id !== 'string' || !id)
      || !Number.isFinite(op.startedAt) || op.startedAt < 0) {
      throw new Error('snapshot inflightOp requires clientId, text, messageIds and a non-negative finite startedAt');
    }
    for (const field of ['expectedPrevTurnId', 'expectedTurnId']) {
      if ((op.kind === 'steer' && field === 'expectedTurnId') || op[field] != null) {
        if (typeof op[field] !== 'string' || !op[field]) {
          throw new Error(`snapshot inflightOp ${field} must be a non-empty string`);
        }
      }
    }
    if (op.serverProcess !== undefined) {
      if (op.kind !== 'start') throw new Error('snapshot steer operation cannot include serverProcess');
      if (!validIdentity(op.serverProcess)) {
        throw new Error('snapshot inflightOp serverProcess has an invalid pid, platform, OS start token or startTimeKind');
      }
    }
  }
  if (snapshot.result != null && (typeof snapshot.result !== 'object' || Array.isArray(snapshot.result))) {
    throw new Error('snapshot result must be an object');
  }
}

function cancellationIds(record, sessionId) {
  if (!record || record.version !== 1 || typeof record.sessionId !== 'string' || !record.sessionId
    || record.sessionId !== String(sessionId)
    || !Array.isArray(record.cancelledInputIds)
    || record.cancelledInputIds.some((id) => typeof id !== 'string' || !id)) {
    throw new Error(`codex-native-relay: invalid cancellation record for child ${sessionId}`);
  }
  return record.cancelledInputIds;
}

/**
 * Durable binding and cursor store. Two copies are maintained and reconciled:
 *  - ignorable Session plugin records (owned by DSH session persistence, survive
 *    stateDir deletion and follow the child Session across hosts);
 *  - atomic JSON snapshots under stateDir (synchronous durability on hard kill).
 * A non-empty threadId mismatch between the two is a hard error, never resolved
 * by silently starting a replacement thread.
 */
class RelayStateStore {
  constructor({ stateDir, ctx, logger, recordApi, workspaceRoots, workerEnv, resolveSessionContext, durabilityTimeoutMs, lifecycleGuard = () => {}, previousDirectory } = {}) {
    this.lifecycleGuard = lifecycleGuard;
    this.trustedDirectory = stateDir ? new TrustedStateDirectory(stateDir, { workspaceRoots, workerEnv }) : null;
    if (previousDirectory && previousDirectory.root === this.trustedDirectory?.root) {
      previousDirectory.assertTrusted();
      // Carry file identities and unfinished parent-directory syncs across the
      // Host's serialized ownership handoff. The new directory validator
      // retains this owner's workspace boundaries.
      this.trustedDirectory.files = new Map(previousDirectory.files);
      this.trustedDirectory.pendingParentSyncs = new Set(previousDirectory.pendingParentSyncs);
    }
    this.stateDir = this.trustedDirectory?.root;
    this.ctx = ctx;
    this.logger = logger;
    this.recordApi = recordApi || null;
    this.recordApiReady = recordApi ? Promise.resolve(recordApi) : null;
    this.corruptFiles = new Map();
    this.snapshots = new Map();
    this.appendChain = Promise.resolve();
    this.requestedSignatures = new Map();
    this.cancellations = new Map();
    this.corruptCancellations = new Map();
    this.cancellationAppendChain = Promise.resolve();
    this.sessionDurability = new SessionDurabilityProof({
      resolveSessionContext,
      ensureRecordApi: (childCtx) => this.ensureRecordApi(childCtx),
      timeoutMs: durabilityTimeoutMs,
    });
    if (this.stateDir) {
      this.readSnapshots();
      this.cancellationDir = path.join(this.stateDir, 'cancellations');
      const cancellationFiles = this.trustedDirectory.directoryExists(this.cancellationDir) ? this.trustedDirectory.list(this.cancellationDir) : [];
      for (const file of cancellationFiles.filter((name) => name.endsWith('.json'))) {
        try {
          const record = JSON.parse(this.trustedDirectory.read(path.join(this.cancellationDir, file)));
          const ids = cancellationIds(record, record?.sessionId);
          if (file !== safeFileName(record.sessionId)) throw new Error('cancellation filename does not match sessionId');
          this.cancellations.set(record.sessionId, new Set(ids));
        } catch (err) {
          if (err instanceof UnsafeStateDirectoryError) throw err;
          this.corruptCancellations.set(file, String(err?.message || err));
        }
      }
    }
  }

  async ensureRecordApi(childCtx = this.ctx) {
    if (this.recordApi) return this.recordApi;
    if (!this.recordApiReady) this.recordApiReady = loadSessionRecordApi(childCtx, this.logger).catch(() => null);
    const api = await this.recordApiReady;
    this.lifecycleGuard();
    this.recordApi = api;
    if (!this.recordApi) this.recordApiReady = null;
    return this.recordApi;
  }

  readSnapshots() {
    let files;
    try {
      files = this.trustedDirectory.list().filter((f) => f.endsWith('.json') && f !== REPORT_FILE);
    } catch (err) {
      throw new Error(`codex-native-relay: cannot read stateDir ${this.stateDir}: ${String(err?.message || err)}`);
    }
    for (const file of files) {
      const full = path.join(this.stateDir, file);
      try {
        const raw = this.trustedDirectory.read(full);
        const parsed = JSON.parse(raw);
        validateSnapshot(parsed);
        if (file !== safeFileName(parsed.sessionId)) {
          throw new Error(`snapshot filename does not match sessionId ${parsed.sessionId}`);
        }
        this.snapshots.set(parsed.sessionId, parsed);
      } catch (err) {
        if (err instanceof UnsafeStateDirectoryError) throw err;
        // A corrupt snapshot may have held the only record of a bound thread id
        // (when session persistence was unavailable). Never silently drop it.
        this.corruptFiles.set(file, String(err?.message || err));
        this.warn(`codex-native-relay: corrupt relay state snapshot ${full}: ${String(err?.message || err)}`);
      }
    }
  }

  assertNoCorruptFor(sessionId) {
    const expected = safeFileName(sessionId);
    if (this.corruptFiles.has(expected)) {
      throw new Error(
        `codex-native-relay: relay state snapshot ${path.join(this.stateDir, expected)} is corrupt (${this.corruptFiles.get(expected)}); `
        + 'refusing to create or replace a Codex thread for this child session',
      );
    }
  }

  getSnapshot(sessionId) {
    this.trustedDirectory?.assertTrusted();
    if (this.stateDir) this.trustedDirectory.assertFile(path.join(this.stateDir, safeFileName(sessionId)), true);
    return this.snapshots.get(String(sessionId));
  }

  captureDurableGuard(state) {
    const sessionId = state.sessionId;
    const threadId = state.threadId;
    const cursor = cursorSignature(state);
    const matches = (value) => value?.threadId === threadId && cursorSignature(value) === cursor;
    const snapshot = this.getSnapshot(sessionId);
    if (snapshot && matches(snapshot)) {
      return () => {
        if (state.threadId !== threadId || cursorSignature(state) !== cursor || !matches(this.getSnapshot(sessionId))) {
          throw new Error('relay submission snapshot credential no longer matches the intent');
        }
      };
    }
    const proof = this.sessionDurability.capture(sessionId, RECORD_TYPE);
    if (!matches(proof.payload)) throw new Error('Session durability proof does not contain this exact submission intent');
    return () => {
      proof.check();
      if (state.threadId !== threadId || cursorSignature(state) !== cursor) throw new Error('relay submission intent changed after its durability proof');
    };
  }

  /**
   * Aggregate all plugin records committed to this Session log. Because a
   * session log is append-only, the first-bound Codex `threadId` is immutable.
   * Input cursors are complete versioned states: a proven undelivered submission
   * may remove ids again, so older records must never restore those ids.
   */
  async readSessionEvents(sessionId, sessionArg) {
    const session = sessionArg || this.sessionFromCtx(sessionId);
    if (!session) return [];
    try {
      if (typeof session.readEvents === 'function') return await session.readEvents();
      if (typeof session.ownEvents === 'function') return session.ownEvents();
      return Array.isArray(session.events) ? session.events : [];
    } catch (err) {
      throw new Error(`codex-native-relay: cannot read persisted relay records for session ${sessionId}: ${String(err?.message || err)}`);
    }
  }

  async readSessionRecord(sessionId, sessionArg) {
    const events = await this.readSessionEvents(sessionId, sessionArg);
    this.lifecycleGuard();
    const records = [];
    for (const ev of events || []) {
      if (!ev || ev.type !== RECORD_TYPE || !ev.data || typeof ev.data !== 'object') continue;
      if (ev.ignorable === false) continue;
      if (ev.data.sessionId !== undefined && String(ev.data.sessionId) !== String(sessionId)) {
        throw new Error(`codex-native-relay: relay record sessionId mismatch (${String(ev.data.sessionId)} != ${sessionId})`);
      }
      records.push(ev.data);
    }
    if (!records.length) return undefined;

    let firstBoundThreadId = null;
    const boundThreadIds = new Set();
    let latest;
    let maxRevision = 0;
    const revisions = new Map();
    for (const r of records) {
      if (r.threadId) {
        boundThreadIds.add(String(r.threadId));
        if (!firstBoundThreadId) firstBoundThreadId = String(r.threadId);
      }
      const rev = Number(r.revision) || 0;
      maxRevision = Math.max(maxRevision, rev);
      if (r.threadId && rev > 0) {
        const signature = cursorSignature(r);
        if (revisions.has(rev) && revisions.get(rev) !== signature) {
          throw new Error(`codex-native-relay: conflicting input cursors at revision ${rev} for child ${sessionId}`);
        }
        revisions.set(rev, signature);
      }
      // Legacy unbound records can trail a valid binding. They may advance the
      // revision floor but cannot replace that binding's complete input cursor.
      if (r.threadId && (!latest || rev >= (Number(latest.revision) || 0))) latest = r;
    }
    // A thread binding is immutable for the life of a child session. Multiple
    // distinct threadIds in one child's session log mean a bug already forked
    // threads: refuse to pick one and fail loudly.
    if (boundThreadIds.size > 1) {
      throw new Error(
        `codex-native-relay: child ${sessionId} has multiple Codex threadIds in its session records (${[...boundThreadIds].join(', ')}); refusing to guess which thread to resume`,
      );
    }
    latest ||= records.reduce((a, b) => (Number(b.revision) || 0) >= (Number(a.revision) || 0) ? b : a);
    return {
      ...latest,
      threadId: firstBoundThreadId || null,
      durableBound: Boolean(firstBoundThreadId || latest.durableBound),
      turnsOnThread: Number(latest.turnsOnThread) || 0,
      processedIds: Array.isArray(latest.processedIds) ? latest.processedIds.map(String) : [],
      cancelledInputIds: Array.isArray(latest.cancelledInputIds) ? latest.cancelledInputIds.map(String) : [],
      cursorRevision: firstBoundThreadId ? (Number(latest.revision) || 0) : -1,
      revision: maxRevision,
    };
  }

  sessionFromCtx(sessionId) {
    try {
      const sessions = this.ctx?.get?.('sessions');
      return sessions?.get?.(sessionId) || undefined;
    } catch {
      return undefined;
    }
  }

  async loadForSession(sessionId, sessionArg) {
    this.lifecycleGuard();
    this.assertNoCorruptFor(sessionId);
    const snap = this.getSnapshot(sessionId);
    const rec = await this.readSessionRecord(sessionId, sessionArg);
    this.lifecycleGuard();
    this.assertNoCorruptCancellationFor(sessionId);
    const cancellationEvents = await this.readSessionEvents(sessionId, sessionArg);
    this.lifecycleGuard();
    // Session reads can yield to host work; revalidate the cached authority
    // after the last read before allowing it to participate in recovery.
    this.getSnapshot(sessionId);
    this.assertNoCorruptCancellationFor(sessionId);
    const cancelled = new Set(this.cancellations.get(String(sessionId)) || []);
    for (const ev of cancellationEvents || []) {
      if (ev?.type !== CANCELLATION_RECORD_TYPE || ev.ignorable === false) continue;
      for (const id of cancellationIds(ev.data, sessionId)) cancelled.add(id);
    }
    this.cancellations.set(String(sessionId), cancelled);
    if (snap?.threadId && rec?.threadId && snap.threadId !== rec.threadId) {
      throw new Error(
        `codex-native-relay: conflicting Codex thread bindings for child ${sessionId} `
        + `(session record ${rec.threadId} vs snapshot ${snap.threadId}); refusing to pick one`,
      );
    }
    const recRev = rec?.threadId ? (Number(rec.cursorRevision ?? rec.revision) || 0) : -1;
    const snapRev = snap?.threadId ? (Number(snap.revision) || 0) : -1;
    if (recRev >= 0 && snapRev >= 0 && recRev === snapRev && cursorSignature(rec) !== cursorSignature(snap)) {
      throw new Error(`codex-native-relay: conflicting snapshot and Session input cursors at revision ${recRev} for child ${sessionId}`);
    }
    let inflightOp;
    if (recRev >= snapRev) inflightOp = rec?.inflightOp || undefined;
    else inflightOp = snap?.inflightOp || undefined;
    const newest = recRev >= snapRev ? (rec || snap || {}) : (snap || rec || {});
    const processedIds = new Set(Array.isArray(newest.processedIds) ? newest.processedIds : []);
    const cancelledInputIds = new Set([...(Array.isArray(newest.cancelledInputIds) ? newest.cancelledInputIds : []), ...cancelled]);
    const threadId = rec?.threadId || snap?.threadId || undefined;
    const finalText = threadId ? (newest.finalText ?? null) : null;
    return {
      threadId: threadId || null,
      durableBound: Boolean(threadId),
      turnsOnThread: Math.max(Number(rec?.turnsOnThread) || 0, Number(snap?.turnsOnThread) || 0),
      lastTurnId: newest.lastTurnId || null,
      activeTurnId: null,
      processedIds,
      processedCount: Number(newest.processedCount) || 0,
      cancelledInputIds,
      interruptPending: Boolean(newest.interruptPending),
      policyStopPending: Boolean(newest.policyStopPending),
      inflightOp: inflightOp || undefined,
      abortRequested: false,
      phase: !threadId && cancelledInputIds.size
        ? 'aborted'
        : (['completed', 'aborted', 'failed'].includes(newest.phase) ? newest.phase : 'idle'),
      finalText,
      finalTurnId: threadId ? (newest.finalTurnId || null) : null,
      lastResult: newest.result || null,
      cursorRevision: Math.max(recRev, snapRev),
      revision: Math.max(Number(rec?.revision) || 0, Number(snap?.revision) || 0),
      restored: Boolean(rec || snap || cancelled.size),
    };
  }

  assertNoCorruptCancellationFor(sessionId) {
    const file = safeFileName(sessionId);
    if (this.cancellationDir && this.trustedDirectory.directoryExists(this.cancellationDir)) {
      this.trustedDirectory.assertFile(path.join(this.cancellationDir, file), true);
    }
    if (this.corruptCancellations.has(file)) {
      throw new Error(`codex-native-relay: corrupt cancellation snapshot for child ${sessionId}: ${this.corruptCancellations.get(file)}`);
    }
  }

  // Cancellation has no binding or cursor revision. Its ids only accumulate,
  // including before thread/start returns and while ordinary persistence waits.
  persistCancelledInputs(state, { guard } = {}) {
    guard = this.writeGuard(guard);
    if (guard) guard();
    const sessionId = String(state.sessionId);
    this.assertNoCorruptCancellationFor(sessionId);
    const ids = new Set([...(this.cancellations.get(sessionId) || []), ...state.cancelledInputIds]);
    const payload = { version: 1, sessionId, cancelledInputIds: [...ids].sort() };
    cancellationIds(payload, sessionId);
    this.cancellations.set(sessionId, ids);
    let snapshotWritten = false;
    let snapshotError;
    if (this.cancellationDir) {
      try {
        this.trustedDirectory.ensureDirectory(this.cancellationDir);
        this.writeAtomic(path.join(this.cancellationDir, safeFileName(sessionId)), JSON.stringify(payload, null, 2) + '\n');
        snapshotWritten = true;
      } catch (err) {
        if (err instanceof UnsafeStateDirectoryError) throw err;
        snapshotError = err;
      }
    }
    this.cancellationAppendChain = this.sessionDurability.enqueue(
      this.cancellationAppendChain, sessionId, CANCELLATION_RECORD_TYPE, payload, { guard },
    );
    if (snapshotWritten) {
      this.cancellationAppendChain.catch((err) => {
        this.warn(`codex-native-relay: Session cancellation persistence failed; durable snapshot retained: ${String(err?.message || err)}`);
      });
      return Promise.resolve(true);
    }
    return this.cancellationAppendChain.then((sessionWritten) => {
      if (!sessionWritten) {
        throw new Error(snapshotError?.message || 'neither a cancellation snapshot nor a Session cancellation record could be persisted');
      }
      return true;
    }).catch((err) => {
      throw new Error(`codex-native-relay: neither a cancellation snapshot nor a Session cancellation record could be persisted: ${snapshotError ? `snapshot: ${snapshotError.message}; ` : ''}Session: ${String(err?.message || err)}`);
    });
  }

  /** Persist synchronously to stateDir (atomic rename) and append to session log if changed. */
  persist(state, { required = false, forceSession = false, lightweight = false, guard } = {}) {
    guard = this.writeGuard(guard);
    if (guard) guard();
    // Never write an unbound (threadId=null) plugin record to a Session log:
    // a pre-bind write must not sit after an already-bound thread in an append-only log.
    if (!state.threadId) {
      return required
        ? Promise.reject(new Error('codex-native-relay: cannot persist an unbound child state'))
        : Promise.resolve(false);
    }

    const sig = recordSignature(state);
    if (this.requestedSignatures.get(state.sessionId) !== sig) {
      state.revision = (state.revision || 0) + 1;
    }
    this.requestedSignatures.set(state.sessionId, sig);
    state.updatedAt = new Date().toISOString();
    const snap = snapshotFromState(state);
    let snapshotWritten = false;
    let snapshotError;
    if (!lightweight && this.stateDir) {
      try {
        const file = path.join(this.stateDir, safeFileName(state.sessionId));
        this.writeAtomic(file, JSON.stringify(snap, null, 2) + '\n');
        this.snapshots.set(state.sessionId, snap);
        this.corruptFiles.delete(safeFileName(state.sessionId));
        this.writeReport();
        snapshotWritten = true;
      } catch (err) {
        if (err instanceof UnsafeStateDirectoryError) throw err;
        snapshotError = err;
        this.warn(`codex-native-relay: cannot persist broker snapshot: ${String(err?.message || err)}`);
      }
    }
    const payload = {
      version: 1,
      sessionId: state.sessionId,
      revision: state.revision,
      ...stateRecordBody(state),
    };
    this.appendChain = this.sessionDurability.enqueue(
      this.appendChain, state.sessionId, RECORD_TYPE, payload, { guard, force: forceSession },
    ).then((written) => {
      this.lifecycleGuard();
      state.lastLoggedSignature = sig;
      return written;
    });
    if (snapshotWritten) {
      this.appendChain.catch((err) => {
        this.warn(`codex-native-relay: Session persistence failed; durable snapshot retained: ${String(err?.message || err)}`);
      });
      return Promise.resolve(true);
    }
    if (required) {
      return this.appendChain.then((sessionWritten) => {
        if (!sessionWritten) {
          throw new Error(snapshotError?.message || 'neither a snapshot nor a Session plugin record could be persisted');
        }
        return true;
      }).catch((err) => {
        throw new Error(`codex-native-relay: neither a snapshot nor a Session plugin record could be persisted: ${snapshotError ? `snapshot: ${snapshotError.message}; ` : ''}Session: ${String(err?.message || err)}`);
      });
    }
    this.appendChain.catch((err) => {
      this.warn(`codex-native-relay: session plugin record append failed: ${String(err?.message || err)}`);
    });
    return Promise.resolve(snapshotWritten);
  }

  writeReport() {
    this.lifecycleGuard();
    if (!this.stateDir) return;
    try {
      const sessions = [...this.snapshots.values()].sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)));
      this.writeAtomic(
        path.join(this.stateDir, REPORT_FILE),
        JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), sessions }, null, 2) + '\n',
      );
    } catch (err) {
      if (err instanceof UnsafeStateDirectoryError) throw err;
      this.warn(`codex-native-relay: cannot write relay report: ${String(err?.message || err)}`);
    }
  }

  writeAtomic(file, text) {
    this.lifecycleGuard();
    this.trustedDirectory.writeAtomic(file, text);
  }

  writeGuard(guard) {
    return () => {
      this.lifecycleGuard();
      guard?.();
    };
  }

  warn(message) {
    try { this.lifecycleGuard(); } catch { return; }
    this.logger?.warn?.(message);
  }
}

module.exports = {
  RECORD_TYPE,
  CANCELLATION_RECORD_TYPE,
  RelayStateStore,
  installAnchorFrom,
  loadSessionRecordApi,
  recordSignature,
};
