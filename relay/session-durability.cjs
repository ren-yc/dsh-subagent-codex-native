'use strict';

const { randomUUID } = require('node:crypto');

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function headerSignature(header, sessionId) {
  if (!header || String(header.id) !== sessionId || typeof header.id !== 'string'
    || !Number.isSafeInteger(header.version) || header.version < 1
    || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0
    || typeof header.isSeeded !== 'boolean') {
    throw new Error('a complete live Session lifecycle header is required for durability proof');
  }
  return canonicalJson(header);
}

function deadlinePromise(work, attempt, label, late) {
  return new Promise((resolve, reject) => {
    let done = false;
    const expire = () => {
      if (done) return;
      done = true;
      attempt.active = false;
      attempt.abort.abort();
      reject(new Error(`Session durability proof timed out during ${label}`));
    };
    const timer = setTimeout(expire, Math.max(0, attempt.deadline - Date.now()));
    Promise.resolve(work).then((value) => {
      if (done) { if (late) late(value); return; }
      done = true;
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Proofs belong to one exact live child and one public persistence identity. */
class SessionDurabilityProof {
  constructor({ resolveSessionContext, ensureRecordApi, timeoutMs = 15000 }) {
    this.resolveSessionContext = resolveSessionContext;
    this.ensureRecordApi = ensureRecordApi;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 15000) : 15000;
    this.records = new Map();
  }

  context(sessionId) {
    const value = this.resolveSessionContext?.(sessionId);
    const { agent, ctx, session } = value || {};
    if (!agent || !ctx || !session || agent.ctx !== ctx || agent.session !== session
      || String(agent.id) !== sessionId || String(session.id) !== sessionId) {
      throw new Error('no verifiable child Agent context for Session durability proof');
    }
    const header = session.header;
    const signature = headerSignature(header, sessionId);
    const backend = ctx.get?.('sessionPersistence');
    if (!backend || typeof backend.identity !== 'symbol' || typeof backend.flush !== 'function' || typeof backend.open !== 'function') {
      throw new Error('no public Session persistence backend in the child Agent context');
    }
    return { agent, ctx, session, header, headerSignature: signature, backend, identity: backend.identity,
      inheritedEventCount: session.inheritedEventCount, firstLifecycleSeq: session.firstLifecycleSeq };
  }

  check(sessionId, captured, attempt, guard) {
    if (!attempt.active || Date.now() >= attempt.deadline) throw new Error('Session durability proof expired');
    if (guard) guard();
    const current = this.context(sessionId);
    for (const name of ['agent', 'ctx', 'session', 'header', 'headerSignature', 'identity', 'inheritedEventCount', 'firstLifecycleSeq']) {
      if (current[name] !== captured[name]) throw new Error('child Session or persistence backend identity changed during durability proof');
    }
    return current;
  }

  capture(sessionId, type) {
    const record = this.records.get(`${sessionId}:${type}`);
    if (!record?.proven) throw new Error('Session submission intent has no completed durability proof');
    const check = () => {
      const current = this.context(sessionId);
      for (const name of ['agent', 'ctx', 'session', 'header', 'headerSignature', 'identity', 'inheritedEventCount', 'firstLifecycleSeq']) {
        if (current[name] !== record[name]) throw new Error('Session durability credential belongs to a previous persistence lifecycle');
      }
      if (!record.proven) throw new Error('Session submission durability credential is no longer valid');
    };
    check();
    return { payload: record.payload, check };
  }

  enqueue(previous, sessionId, type, payload, { guard, force = false } = {}) {
    const attempt = { active: true, deadline: Date.now() + this.timeoutMs, abort: new AbortController() };
    // Detach before this request waits behind another write. Later state
    // mutations must not alter the record whose exact seq is being proved.
    const immutablePayload = JSON.parse(JSON.stringify(payload));
    const work = Promise.resolve(previous).catch(() => {}).then(() => this.prove(String(sessionId), type, immutablePayload, { guard, force, attempt }));
    return deadlinePromise(work, attempt, 'queue or persistence barrier').finally(() => { attempt.active = false; });
  }

  async prove(sessionId, type, payload, { guard, force, attempt }) {
    if (guard) guard();
    const captured = this.context(sessionId);
    this.check(sessionId, captured, attempt, guard);
    const signature = canonicalJson(payload);
    const key = `${sessionId}:${type}`;
    let record = this.records.get(key);
    const matches = record && record.session === captured.session && record.ctx === captured.ctx
      && record.agent === captured.agent && record.identity === captured.identity
      && record.header === captured.header && record.headerSignature === captured.headerSignature
      && record.signature === signature;
    if (!matches || force) {
      const api = await deadlinePromise(this.ensureRecordApi(captured.ctx), attempt, 'record API');
      this.check(sessionId, captured, attempt, guard);
      if (!api || typeof api.appendPluginRecord !== 'function') throw new Error('Session plugin record append API is unavailable');
      const data = JSON.parse(JSON.stringify({ ...payload, proofId: randomUUID() }));
      const dataSignature = canonicalJson(data);
      const seq = api.appendPluginRecord(captured.session, type, data);
      if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Session plugin record append did not return an exact seq');
      record = { ...captured, signature, dataSignature, seq, type, payload, proven: false };
      this.records.set(key, record);
    }
    this.check(sessionId, captured, attempt, guard);
    if (record.proven) return true;
    await deadlinePromise(captured.backend.flush(), attempt, 'public persistence flush');
    this.check(sessionId, captured, attempt, guard);
    let handle;
    try {
      handle = await deadlinePromise(captured.backend.open(sessionId, 'read', { signal: attempt.abort.signal }), attempt, 'read handle open', (lateHandle) => {
        Promise.resolve().then(() => lateHandle?.close()).catch(() => {});
      });
      this.check(sessionId, captured, attempt, guard);
      if (!handle || handle.id !== sessionId || handle.access !== 'read'
        || headerSignature(handle.header, sessionId) !== captured.headerSignature
        || handle.inheritedEventCount !== captured.inheritedEventCount
        || typeof handle.read !== 'function' || typeof handle.close !== 'function') {
        throw new Error('persisted Session header or read handle does not match the live child lifecycle');
      }
      const result = await deadlinePromise(handle.read(record.seq, 1, { signal: attempt.abort.signal }), attempt, 'exact record readback');
      this.check(sessionId, captured, attempt, guard);
      const events = result?.events;
      const event = Array.isArray(events) && events.length === 1 ? events[0] : undefined;
      if (!event || event.seq !== record.seq || event.type !== type || event.ignorable !== true
        || canonicalJson(event.data) !== record.dataSignature) {
        throw new Error('persisted Session record does not match the exact seq, type, payload and proofId');
      }
    } finally {
      if (handle && typeof handle.close === 'function') {
        await deadlinePromise(Promise.resolve().then(() => handle.close()), attempt, 'read handle close');
      }
    }
    this.check(sessionId, captured, attempt, guard);
    record.proven = true;
    return true;
  }
}

module.exports = { SessionDurabilityProof, canonicalJson };
