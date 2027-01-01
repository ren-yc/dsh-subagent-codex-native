'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const RECORD_TYPE = 'plugin:dsh-subagent-codex-native/relay-state';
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

function recordSignature(state) {
  const ids = [...state.processedIds];
  return JSON.stringify({
    threadId: state.threadId || null,
    durableBound: Boolean(state.durableBound),
    turnsOnThread: state.turnsOnThread || 0,
    lastTurnId: state.lastTurnId || null,
    processedCount: ids.length,
    lastProcessedId: ids.at(-1) || null,
    inflightOp: state.inflightOp || null,
    phase: state.phase || 'idle',
    finalText: state.finalText || null,
  });
}

function snapshotFromState(state) {
  return {
    schemaVersion: 2,
    relayAbiVersion: 1,
    revision: (state.revision || 0) + 1,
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
    inflightOp: state.inflightOp || undefined,
    finalText: state.finalText || undefined,
    result: state.lastResult || undefined,
    createdAt: state.createdAt,
    updatedAt: new Date().toISOString(),
  };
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
  constructor({ stateDir, ctx, logger, recordApi }) {
    this.stateDir = stateDir;
    this.ctx = ctx;
    this.logger = logger;
    this.recordApi = recordApi || null;
    this.recordApiReady = recordApi ? Promise.resolve(recordApi) : null;
    this.corruptFiles = new Map();
    this.snapshots = new Map();
    this.appendChain = Promise.resolve();
    if (this.stateDir) {
      fs.mkdirSync(this.stateDir, { recursive: true });
      this.readSnapshots();
    }
  }

  async ensureRecordApi() {
    if (this.recordApi) return this.recordApi;
    if (!this.recordApiReady) this.recordApiReady = loadSessionRecordApi(this.ctx, this.logger).catch(() => null);
    this.recordApi = await this.recordApiReady;
    return this.recordApi;
  }

  readSnapshots() {
    let files;
    try {
      files = fs.readdirSync(this.stateDir).filter((f) => f.endsWith('.json') && f !== REPORT_FILE);
    } catch (err) {
      throw new Error(`codex-native-relay: cannot read stateDir ${this.stateDir}: ${String(err?.message || err)}`);
    }
    for (const file of files) {
      const full = path.join(this.stateDir, file);
      try {
        const raw = fs.readFileSync(full, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.sessionId !== 'string') {
          throw new Error('snapshot must be an object with a string sessionId');
        }
        if (file !== safeFileName(parsed.sessionId)) {
          throw new Error(`snapshot filename does not match sessionId ${parsed.sessionId}`);
        }
        this.snapshots.set(parsed.sessionId, parsed);
      } catch (err) {
        // A corrupt snapshot may have held the only record of a bound thread id
        // (when session persistence was unavailable). Never silently drop it.
        this.corruptFiles.set(file, String(err?.message || err));
        this.logger?.warn?.(`codex-native-relay: corrupt relay state snapshot ${full}: ${String(err?.message || err)}`);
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
    return this.snapshots.get(String(sessionId));
  }

  /**
   * Aggregate all plugin records committed to this Session log. Because a
   * session log is append-only, message deduplication state (`processedIds`)
   * and the first-bound Codex `threadId` are monotonic facts accumulated across
   * records, never properties of a single latest row alone.
   */
  async readSessionRecord(sessionId, sessionArg) {
    const session = sessionArg || this.sessionFromCtx(sessionId);
    if (!session) return undefined;
    let events;
    try {
      if (typeof session.readEvents === 'function') events = await session.readEvents();
      else if (typeof session.ownEvents === 'function') events = session.ownEvents();
      else if (Array.isArray(session.events)) events = session.events;
      else return undefined;
    } catch (err) {
      throw new Error(`codex-native-relay: cannot read persisted relay records for session ${sessionId}: ${String(err?.message || err)}`);
    }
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
    let latest = records[0];
    let maxRevision = 0;
    const processedIds = new Set();
    let maxTurns = 0;
    for (const r of records) {
      if (r.threadId) {
        boundThreadIds.add(String(r.threadId));
        if (!firstBoundThreadId) firstBoundThreadId = String(r.threadId);
      }
      if (Array.isArray(r.processedIds)) for (const id of r.processedIds) if (id) processedIds.add(String(id));
      maxTurns = Math.max(maxTurns, Number(r.turnsOnThread) || 0);
      const rev = Number(r.revision) || 0;
      maxRevision = Math.max(maxRevision, rev);
      if (rev >= (Number(latest.revision) || 0)) latest = r;
    }
    // A thread binding is immutable for the life of a child session. Multiple
    // distinct threadIds in one child's session log mean a bug already forked
    // threads: refuse to pick one and fail loudly.
    if (boundThreadIds.size > 1) {
      throw new Error(
        `codex-native-relay: child ${sessionId} has multiple Codex threadIds in its session records (${[...boundThreadIds].join(', ')}); refusing to guess which thread to resume`,
      );
    }
    return {
      ...latest,
      threadId: firstBoundThreadId || null,
      durableBound: Boolean(firstBoundThreadId || latest.durableBound),
      turnsOnThread: Math.max(maxTurns, Number(latest.turnsOnThread) || 0),
      processedIds: [...processedIds],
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
    this.assertNoCorruptFor(sessionId);
    const snap = this.getSnapshot(sessionId);
    const rec = await this.readSessionRecord(sessionId, sessionArg);
    if (snap?.threadId && rec?.threadId && snap.threadId !== rec.threadId) {
      throw new Error(
        `codex-native-relay: conflicting Codex thread bindings for child ${sessionId} `
        + `(session record ${rec.threadId} vs snapshot ${snap.threadId}); refusing to pick one`,
      );
    }
    const recRev = Number(rec?.revision) || 0;
    const snapRev = Number(snap?.revision) || 0;
    const processedIds = new Set([
      ...(Array.isArray(rec?.processedIds) ? rec.processedIds : []),
      ...(Array.isArray(snap?.processedIds) ? snap.processedIds : []),
    ]);
    let inflightOp;
    if (recRev >= snapRev) inflightOp = rec?.inflightOp || undefined;
    else inflightOp = snap?.inflightOp || undefined;
    const newest = recRev >= snapRev ? (rec || snap || {}) : (snap || rec || {});
    const threadId = rec?.threadId || snap?.threadId || undefined;
    const finalText = threadId
      ? (newest.finalText || rec?.finalText || snap?.finalText || null)
      : null;
    return {
      threadId: threadId || null,
      durableBound: Boolean(threadId),
      turnsOnThread: Math.max(Number(rec?.turnsOnThread) || 0, Number(snap?.turnsOnThread) || 0),
      lastTurnId: newest.lastTurnId || null,
      activeTurnId: null,
      processedIds,
      processedCount: Number(newest.processedCount) || 0,
      inflightOp: inflightOp || undefined,
      abortRequested: false,
      phase: 'idle',
      finalText,
      lastResult: newest.result || null,
      revision: Math.max(recRev, snapRev),
      restored: Boolean(rec || snap),
    };
  }

  /** Persist synchronously to stateDir (atomic rename) and append to session log if changed. */
  persist(state, { required = false, flush = false, forceSession = false, lightweight = false } = {}) {
    // Never write an unbound (threadId=null) plugin record to a Session log:
    // a pre-bind write must not sit after an already-bound thread in an append-only log.
    if (!state.threadId) return Promise.resolve();

    if (!lightweight) state.revision = (state.revision || 0) + 1;
    state.updatedAt = new Date().toISOString();
    const snap = snapshotFromState(state);
    if (!lightweight) state.revision = snap.revision;
    if (!lightweight && this.stateDir) {
      try {
        const file = path.join(this.stateDir, safeFileName(state.sessionId));
        this.writeAtomic(file, JSON.stringify(snap, null, 2) + '\n');
        this.snapshots.set(state.sessionId, snap);
        this.corruptFiles.delete(safeFileName(state.sessionId));
        this.writeReport();
      } catch (err) {
        this.logger?.warn?.(`codex-native-relay: cannot persist broker snapshot: ${String(err?.message || err)}`);
        if (required) throw new Error(`codex-native-relay: durable snapshot write failed: ${String(err?.message || err)}`);
      }
    }
    const sig = recordSignature(state);
    if (!forceSession && sig === state.lastLoggedSignature) return Promise.resolve();
    state.lastLoggedSignature = sig;
    const payload = {
      version: 1,
      sessionId: state.sessionId,
      revision: state.revision,
      threadId: state.threadId || null,
      durableBound: Boolean(state.durableBound),
      turnsOnThread: state.turnsOnThread || 0,
      lastTurnId: state.lastTurnId || null,
      processedIds: [...state.processedIds],
      inflightOp: state.inflightOp || null,
      phase: state.phase || 'idle',
      finalText: state.finalText || null,
    };
    const run = async () => {
      const api = await this.ensureRecordApi();
      if (!api) return false;
      const session = this.sessionFromCtx(state.sessionId);
      if (!session) return false;
      api.appendPluginRecord(session, RECORD_TYPE, payload);
      if (flush && this.ctx) {
        const sessions = this.ctx.get?.('sessions');
        if (typeof sessions?.flush === 'function') {
          const ok = await sessions.flush(session);
          if (!ok) throw new Error('no Session durability listener participated in flush');
        }
      }
      return true;
    };
    this.appendChain = this.appendChain.catch(() => {}).then(run);
    if (required) {
      return this.appendChain.catch((err) => {
        throw new Error(`codex-native-relay: session plugin record write failed: ${String(err?.message || err)}`);
      });
    }
    this.appendChain.catch((err) => {
      this.logger?.warn?.(`codex-native-relay: session plugin record append failed: ${String(err?.message || err)}`);
    });
    return Promise.resolve();
  }

  writeReport() {
    if (!this.stateDir) return;
    try {
      const sessions = [...this.snapshots.values()].sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)));
      this.writeAtomic(
        path.join(this.stateDir, REPORT_FILE),
        JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), sessions }, null, 2) + '\n',
      );
    } catch (err) {
      this.logger?.warn?.(`codex-native-relay: cannot write relay report: ${String(err?.message || err)}`);
    }
  }

  writeAtomic(file, text) {
    const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, file);
  }
}

module.exports = {
  RECORD_TYPE,
  RelayStateStore,
  installAnchorFrom,
  loadSessionRecordApi,
  recordSignature,
};
